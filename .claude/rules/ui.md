---
paths:
  - "src/**/*.{ts,tsx,css}"
---

# The window (React)

- It renders and sends commands. Anything that must survive a reload belongs to the daemon.
- Call the daemon with `rpc("method", params)` from `src/api.ts`. Wrap user actions in `act(...)`
  from `useStore()`: it shows the failure in a toast instead of swallowing it. Read data that is not
  in the snapshot with `useQuery`.
- `src/types.ts` mirrors what the daemon returns and is written by hand. Change both sides together.
- Colours, radii and shadows come from the tokens at the top of `src/styles.css`. No literal colour
  in a component, and check both themes.
- Reuse what exists: `.btn`, `.btn.primary`, `.icon-btn`, `.menu`, `.menu-item`. Icons come from
  `lucide-react`, with `strokeWidth={1.75}`. There is no component library: do not add one unasked.
- The look is quiet: neutral greys, colour only for a state, one primary button per view.
- Interface text is in English, short and concrete. An empty screen says what to do next.
- Icon-only buttons need an `aria-label`. The end-to-end tests find elements by role and name, so
  renaming a label can break them: search `e2e/` first.
- The same code runs in a plain browser in development. Guard native calls with `isTauri()`.
- Put logic in a plain `.ts` file next to the component, where Vitest can test it without a DOM.
