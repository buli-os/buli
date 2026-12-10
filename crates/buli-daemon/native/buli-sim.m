// buli-sim — bridge between the Buli daemon and one booted iOS simulator.
//
//   buli-sim <udid> [developer-dir]
//
// It reads the simulator's screen and injects touches, keys and buttons through Xcode's private
// frameworks (CoreSimulator, SimulatorKit), the same path Simulator.app uses. Nothing is linked
// statically: every class, selector and function is looked up at start, so an Xcode update that
// removes one produces a readable error instead of a crash in the daemon.
//
// stdout — frames `[type:1][length:4, big endian][payload]`:
//   'J'  a JPEG of the screen (sent only when the screen changed)
//   'S'  a screenshot: id(4) width(4) height(4), then the image bytes
//   'E'  a JSON event: ready, error, stopped
// stdin — one JSON command per line: touch, key, button, shot, size, stream.
//
// Built without ARC: several of the private initialisers are failable Swift inits whose
// ownership ARC would get wrong through objc_msgSend.

#import <CoreImage/CoreImage.h>
#import <Foundation/Foundation.h>
#import <IOSurface/IOSurface.h>
#import <ImageIO/ImageIO.h>
#import <dlfcn.h>
#import <objc/message.h>
#import <objc/runtime.h>

#define SEL_(s) NSSelectorFromString(@s)

// IndigoHIDMessageForMouseNSEvent(point, secondPoint, target, NSEventType, edge, size).
// SimulatorKit itself calls it with a point already in 0…1 and a size of 1×1.
typedef void *(*MouseFn)(CGPoint *point, CGPoint *second, uint32_t target, uint64_t eventType, uint64_t edge, CGSize size);
typedef void *(*ButtonFn)(uint32_t source, uint32_t direction, uint32_t target);
typedef void *(*KeyFn)(uint32_t usage, uint32_t direction);

static const uint32_t kTargetTouch = 0x32;
static const uint32_t kTargetButton = 0x33;
static const uint32_t kButtonHome = 0x0;
static const uint32_t kDown = 1, kUp = 2;
// NSEventType values the mouse builder understands.
static const uint64_t kMouseDown = 1, kMouseUp = 2, kMouseDragged = 6;

static MouseFn mouseFn;
static ButtonFn buttonFn;
static KeyFn keyFn;
static id device;
static id hid;
static id simScreen; // the SimScreen proxy that owns the framebuffer
static IOSurfaceRef surface;
static uint32_t lastSeed;
static BOOL streaming = YES;
static BOOL forceFrame = YES;
static double maxWidth = 720;
static CIContext *ciContext;
static CGColorSpaceRef srgb;
static dispatch_queue_t outQueue;

// ------------------------------------------------------------------ output

static void writeAll(const void *bytes, size_t length) {
  const uint8_t *p = bytes;
  while (length > 0) {
    ssize_t n = write(STDOUT_FILENO, p, length);
    if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
    if (n <= 0) exit(0); // the daemon went away
    p += n;
    length -= (size_t)n;
  }
}

static void sendFrame(char type, NSData *head, NSData *body) {
  NSData *h = [head retain], *b = [body retain];
  dispatch_async(outQueue, ^{
    uint32_t length = htonl((uint32_t)(h.length + b.length));
    writeAll(&type, 1);
    writeAll(&length, 4);
    if (h.length) writeAll(h.bytes, h.length);
    if (b.length) writeAll(b.bytes, b.length);
    [h release];
    [b release];
  });
}

static void sendEvent(NSDictionary *event) {
  NSData *json = [NSJSONSerialization dataWithJSONObject:event options:0 error:nil];
  sendFrame('E', nil, json);
}

static void fail(NSString *code, NSString *message) {
  sendEvent(@{ @"e" : @"error", @"code" : code, @"message" : message });
  dispatch_sync(outQueue, ^{
  });
  exit(3);
}

// ------------------------------------------------------------------ setup

static NSString *developerDir(int argc, const char **argv) {
  if (argc > 2 && strlen(argv[2]) > 0) return [NSString stringWithUTF8String:argv[2]];
  const char *env = getenv("DEVELOPER_DIR");
  if (env && strlen(env) > 0) return [NSString stringWithUTF8String:env];
  NSTask *task = [[[NSTask alloc] init] autorelease];
  task.executableURL = [NSURL fileURLWithPath:@"/usr/bin/xcode-select"];
  task.arguments = @[ @"-p" ];
  NSPipe *pipe = [NSPipe pipe];
  task.standardOutput = pipe;
  task.standardError = [NSPipe pipe];
  if (![task launchAndReturnError:nil]) return nil;
  NSData *out = [pipe.fileHandleForReading readDataToEndOfFile];
  [task waitUntilExit];
  NSString *dir = [[[NSString alloc] initWithData:out encoding:NSUTF8StringEncoding] autorelease];
  dir = [dir stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  return dir.length ? dir : nil;
}

static void *need(const char *symbol) {
  void *p = dlsym(RTLD_DEFAULT, symbol);
  if (!p) fail(@"unsupported", [NSString stringWithFormat:@"Missing: %s", symbol]);
  return p;
}

static Class needClass(NSString *name) {
  Class c = NSClassFromString(name);
  if (!c) fail(@"unsupported", [NSString stringWithFormat:@"Missing: %@", name]);
  return c;
}

static void needSelector(id object, NSString *selector, NSString *owner) {
  if (![object respondsToSelector:NSSelectorFromString(selector)]) fail(@"unsupported", [NSString stringWithFormat:@"Missing: %@ %@", owner, selector]);
}

static void load(NSString *dev) {
  NSString *core = @"/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator";
  NSString *kit = [[dev stringByDeletingLastPathComponent] stringByAppendingPathComponent:@"SharedFrameworks/SimulatorKit.framework/SimulatorKit"];
  if (!dlopen(core.fileSystemRepresentation, RTLD_NOW)) fail(@"unsupported", @"Missing: CoreSimulator.framework");
  if (!dlopen(kit.fileSystemRepresentation, RTLD_NOW)) fail(@"unsupported", @"Missing: SimulatorKit.framework");
  mouseFn = need("IndigoHIDMessageForMouseNSEvent");
  buttonFn = need("IndigoHIDMessageForButton");
  keyFn = need("IndigoHIDMessageForKeyboardArbitrary");
}

static id findDevice(NSString *dev, NSString *udid) {
  Class Context = needClass(@"SimServiceContext");
  NSError *error = nil;
  id context = ((id (*)(id, SEL, id, NSError **))objc_msgSend)(Context, SEL_("sharedServiceContextForDeveloperDir:error:"), dev, &error);
  if (!context) fail(@"unavailable", [NSString stringWithFormat:@"CoreSimulator did not start: %@", error.localizedDescription ?: @"unknown error"]);
  id set = ((id (*)(id, SEL, NSError **))objc_msgSend)(context, SEL_("defaultDeviceSetWithError:"), &error);
  if (!set) fail(@"unavailable", [NSString stringWithFormat:@"No simulator device set: %@", error.localizedDescription ?: @"unknown error"]);
  for (id d in [set valueForKey:@"devices"]) {
    if ([[[d valueForKey:@"UDID"] UUIDString] caseInsensitiveCompare:udid] == NSOrderedSame) return d;
  }
  return nil;
}

static BOOL booted(void) { return [[device valueForKey:@"state"] intValue] == 3; }

static void useSurface(IOSurfaceRef s) {
  if (!s || s == surface) return;
  CFRetain(s);
  if (surface) CFRelease(surface);
  surface = s;
  forceFrame = YES;
}

static BOOL refreshSurface(void) {
  if (![simScreen respondsToSelector:SEL_("framebufferSurface")]) return NO;
  IOSurfaceRef s = (IOSurfaceRef)((id (*)(id, SEL))objc_msgSend)(simScreen, SEL_("framebufferSurface"));
  if (!s) return NO;
  useSurface(s);
  return YES;
}

// The simulator swaps framebuffers (after an app launch, a rotation, a resolution change).
// Without these callbacks we would keep drawing a surface that is no longer on screen.
static void watchScreen(void) {
  SEL sel = SEL_("registerScreenCallbacksWithUUID:callbackQueue:frameCallback:surfacesChangedCallback:propertiesChangedCallback:");
  if (![simScreen respondsToSelector:sel]) return; // fall back to polling the surface
  void (^frame)(void) = ^{
    forceFrame = YES;
  };
  void (^surfaces)(id, id) = ^(id unmasked, id masked) {
    useSurface((IOSurfaceRef)unmasked);
  };
  void (^properties)(id) = ^(id p) {
    forceFrame = YES;
  };
  ((void (*)(id, SEL, id, id, id, id, id))objc_msgSend)(simScreen, sel, [NSUUID UUID], dispatch_get_main_queue(), frame, surfaces, properties);
}

static void attachScreen(void) {
  Class Screen = needClass(@"SimulatorKit.SimDeviceScreen");
  id chosen = nil;
  for (unsigned sid = 0; sid < 8 && !chosen; sid++) {
    id screen = ((id (*)(id, SEL, id, unsigned))objc_msgSend)([Screen alloc], SEL_("initWithDevice:screenID:"), device, sid);
    if (!screen) continue;
    BOOL isDefault = [screen respondsToSelector:SEL_("isDefault")] ? ((BOOL (*)(id, SEL))objc_msgSend)(screen, SEL_("isDefault")) : YES;
    if (isDefault) chosen = screen;
  }
  if (!chosen) fail(@"unavailable", @"The simulator has no screen yet");
  needSelector(chosen, @"screen", @"SimDeviceScreen");
  // The proxy needs a moment after the device boots.
  for (int i = 0; i < 100; i++) {
    simScreen = [chosen performSelector:SEL_("screen")];
    if (simScreen && refreshSurface()) break;
    [[NSRunLoop currentRunLoop] runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.1]];
  }
  if (!surface) fail(@"unavailable", @"The simulator screen is not ready");
  [simScreen retain];
  watchScreen();
}

static void attachInput(void) {
  Class Client = needClass(@"SimulatorKit.SimDeviceLegacyHIDClient");
  NSError *error = nil;
  hid = ((id (*)(id, SEL, id, NSError **))objc_msgSend)([Client alloc], SEL_("initWithDevice:error:"), device, &error);
  if (!hid) fail(@"unavailable", [NSString stringWithFormat:@"Input is not available: %@", error.localizedDescription ?: @"unknown error"]);
  needSelector(hid, @"sendWithMessage:freeWhenDone:completionQueue:completion:", @"SimDeviceLegacyHIDClient");
}

// ------------------------------------------------------------------ input

static void sendMessage(void *message) {
  if (!message) return; // the builder throttles drags to about 60 per second
  ((void (*)(id, SEL, void *, BOOL, id, id))objc_msgSend)(hid, SEL_("sendWithMessage:freeWhenDone:completionQueue:completion:"), message, YES, dispatch_get_main_queue(), ^(NSError *error) {
    if (error) sendEvent(@{ @"e" : @"warning", @"message" : error.localizedDescription ?: @"input rejected" });
  });
}

static double clamp01(double v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

static void touch(NSString *phase, double x, double y) {
  CGPoint point = CGPointMake(clamp01(x), clamp01(y));
  uint64_t type = [phase isEqual:@"down"] ? kMouseDown : [phase isEqual:@"up"] ? kMouseUp : kMouseDragged;
  sendMessage(mouseFn(&point, NULL, kTargetTouch, type, 0, CGSizeMake(1, 1)));
}

static void key(uint32_t usage, BOOL down) { sendMessage(keyFn(usage, down ? kDown : kUp)); }

static void button(NSString *name) {
  if (![name isEqual:@"home"]) return;
  sendMessage(buttonFn(kButtonHome, kDown, kTargetButton));
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 80 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
    sendMessage(buttonFn(kButtonHome, kUp, kTargetButton));
  });
}

// ------------------------------------------------------------------ screen

static CIImage *screenImage(double maxEdgeOrWidth, BOOL byWidth) {
  CIImage *image = [CIImage imageWithIOSurface:surface];
  double w = IOSurfaceGetWidth(surface), h = IOSurfaceGetHeight(surface);
  double limit = byWidth ? w : MAX(w, h);
  double scale = maxEdgeOrWidth > 0 && limit > maxEdgeOrWidth ? maxEdgeOrWidth / limit : 1;
  if (scale < 1) image = [image imageByApplyingTransform:CGAffineTransformMakeScale(scale, scale)];
  return image;
}

static void pushFrame(void) {
  if (!surface) return;
  uint32_t seed = IOSurfaceGetSeed(surface);
  if (!forceFrame && seed == lastSeed) return;
  lastSeed = seed;
  forceFrame = NO;
  @autoreleasepool {
    CIImage *image = screenImage(maxWidth, YES);
    NSData *jpeg = [ciContext JPEGRepresentationOfImage:image colorSpace:srgb options:@{ (id)kCGImageDestinationLossyCompressionQuality : @0.72 }];
    if (jpeg) sendFrame('J', nil, jpeg);
  }
}

static void screenshot(uint32_t ident, double maxEdge, BOOL jpeg) {
  @autoreleasepool {
    refreshSurface();
    CIImage *image = screenImage(maxEdge, NO);
    NSData *data = jpeg ? [ciContext JPEGRepresentationOfImage:image colorSpace:srgb options:@{ (id)kCGImageDestinationLossyCompressionQuality : @0.85 }]
                        : [ciContext PNGRepresentationOfImage:image format:kCIFormatRGBA8 colorSpace:srgb options:@{}];
    uint32_t head[3] = { htonl(ident), htonl((uint32_t)llround(image.extent.size.width)), htonl((uint32_t)llround(image.extent.size.height)) };
    sendFrame('S', [NSData dataWithBytes:head length:sizeof head], data ?: [NSData data]);
  }
}

static NSDictionary *geometry(void) {
  return @{ @"w" : @(IOSurfaceGetWidth(surface)), @"h" : @(IOSurfaceGetHeight(surface)) };
}

// ------------------------------------------------------------------ commands

static void handle(NSDictionary *c) {
  NSString *t = c[@"t"];
  if ([t isEqual:@"touch"]) touch(c[@"phase"], [c[@"x"] doubleValue], [c[@"y"] doubleValue]);
  else if ([t isEqual:@"key"]) key([c[@"usage"] unsignedIntValue], [c[@"down"] boolValue]);
  else if ([t isEqual:@"button"]) button(c[@"name"]);
  else if ([t isEqual:@"shot"]) screenshot([c[@"id"] unsignedIntValue], [c[@"maxEdge"] doubleValue], [c[@"format"] isEqual:@"jpeg"]);
  else if ([t isEqual:@"size"]) {
    maxWidth = MAX(120, [c[@"w"] doubleValue]);
    forceFrame = YES;
  } else if ([t isEqual:@"stream"]) {
    streaming = [c[@"on"] boolValue];
    forceFrame = streaming;
  }
}

static void readCommands(void) {
  char *line = NULL;
  size_t cap = 0;
  ssize_t n;
  for (;;) {
    n = getline(&line, &cap, stdin);
    if (n <= 0) {
      if (ferror(stdin) && errno == EINTR) {
        clearerr(stdin);
        continue;
      }
      break;
    }
    @autoreleasepool {
      NSData *data = [NSData dataWithBytes:line length:(NSUInteger)n];
      NSDictionary *c = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
      if ([c isKindOfClass:NSDictionary.class]) {
        dispatch_async(dispatch_get_main_queue(), ^{
          @try {
            handle(c);
          } @catch (NSException *e) {
            sendEvent(@{ @"e" : @"warning", @"message" : e.reason ?: @"command failed" });
          }
        });
      }
    }
  }
  exit(0); // stdin closed: the daemon is gone or asked us to stop
}

int main(int argc, const char **argv) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    outQueue = dispatch_queue_create("buli-sim.out", DISPATCH_QUEUE_SERIAL);
    if (argc < 2) fail(@"usage", @"usage: buli-sim <udid> [developer-dir]");
    NSString *udid = [NSString stringWithUTF8String:argv[1]];
    NSString *dev = developerDir(argc, argv);
    if (!dev) fail(@"no-xcode", @"Xcode was not found (xcode-select -p failed)");
    @try {
      load(dev);
      device = [findDevice(dev, udid) retain];
      if (!device) fail(@"no-device", [NSString stringWithFormat:@"No simulator with id %@", udid]);
      if (!booted()) fail(@"not-booted", @"The simulator is not running");
      attachScreen();
      attachInput();
    } @catch (NSException *e) {
      fail(@"unsupported", [NSString stringWithFormat:@"This version of Xcode is not supported: %@", e.reason ?: e.name]);
    }
    ciContext = [[CIContext contextWithOptions:@{ kCIContextCacheIntermediates : @NO }] retain];
    srgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);

    NSMutableDictionary *ready = [NSMutableDictionary dictionaryWithDictionary:geometry()];
    ready[@"e"] = @"ready";
    ready[@"name"] = [device valueForKey:@"name"] ?: @"";
    sendEvent(ready);

    [NSThread detachNewThreadWithBlock:^{
      readCommands();
    }];

    __block int tick = 0;
    dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, NSEC_PER_SEC / 30, NSEC_PER_MSEC);
    dispatch_source_set_event_handler(timer, ^{
      @try {
        if (++tick % 30 == 0) {
          if (!booted()) {
            sendEvent(@{ @"e" : @"stopped" });
            dispatch_sync(outQueue, ^{
            });
            exit(0);
          }
          size_t w = IOSurfaceGetWidth(surface), h = IOSurfaceGetHeight(surface);
          refreshSurface();
          if (IOSurfaceGetWidth(surface) != w || IOSurfaceGetHeight(surface) != h) {
            NSMutableDictionary *g = [NSMutableDictionary dictionaryWithDictionary:geometry()];
            g[@"e"] = @"geometry";
            sendEvent(g);
          }
        }
        if (streaming) pushFrame();
      } @catch (NSException *e) {
        sendEvent(@{ @"e" : @"warning", @"message" : e.reason ?: @"frame failed" });
      }
    });
    dispatch_resume(timer);
    dispatch_main();
  }
  return 0;
}
