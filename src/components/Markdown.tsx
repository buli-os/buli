import { Check, Copy } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import { parseInline, parseMarkdown, type Inline, type MdBlock } from "../lib";
import { useStore } from "../store";

export function InlineText({ text }: { text: string }) {
  return <Inl inl={parseInline(text)} />;
}

function Inl({ inl }: { inl: Inline[] }) {
  return (
    <>
      {inl.map((x, i) => {
        if (x.t === "code") return <code key={i}>{x.s}</code>;
        if (x.t === "strong") return <strong key={i}>{x.inl ? <Inl inl={x.inl} /> : x.s}</strong>;
        if (x.t === "em") return <em key={i}>{x.inl ? <Inl inl={x.inl} /> : x.s}</em>;
        if (x.t === "link")
          return (
            <a key={i} href={x.href} target="_blank" rel="noreferrer">
              {x.s}
            </a>
          );
        return <Fragment key={i}>{x.s}</Fragment>;
      })}
    </>
  );
}

/** A quote or a code block, with a button that copies its source text. */
function CopyBlock({ text, children }: { text: string; children: ReactNode }) {
  const { toast } = useStore();
  const [copied, setCopied] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => toast("Could not copy the text"),
    );
  return (
    <div className="md-block">
      {children}
      <button type="button" className="icon-btn md-copy" onClick={copy} title="Copy" aria-label="Copy">
        {copied ? <Check size={15} /> : <Copy size={15} strokeWidth={1.75} />}
      </button>
    </div>
  );
}

/** Renders Markdown as React elements (never as raw HTML). */
export function Markdown({ text, className }: { text: string; className?: string }) {
  return (
    <div className={className ?? "md"}>
      <Blocks blocks={parseMarkdown(text)} />
    </div>
  );
}

function Blocks({ blocks }: { blocks: MdBlock[] }) {
  return (
    <>
      {blocks.map((b, i) => {
        switch (b.t) {
          case "h": {
            const Tag = (`h${Math.min(6, b.level + 2)}`) as "h3";
            return (
              <Tag key={i}>
                <Inl inl={b.inl} />
              </Tag>
            );
          }
          case "p":
            return (
              <p key={i}>
                <Inl inl={b.inl} />
              </p>
            );
          case "ul":
          case "ol": {
            const L = b.t;
            return (
              <L key={i} start={b.t === "ol" ? b.start : undefined}>
                {b.items.map((it, j) => (
                  <li key={j} className={b.depth?.[j] ? "sub" : undefined} style={b.depth?.[j] ? { marginLeft: b.depth[j] * 22 } : undefined}>
                    <Inl inl={it} />
                  </li>
                ))}
              </L>
            );
          }
          case "code":
            return (
              <CopyBlock key={i} text={b.s}>
                <pre className="md-code">{b.s}</pre>
              </CopyBlock>
            );
          case "quote":
            return (
              <CopyBlock key={i} text={b.s}>
                <blockquote>
                  <Blocks blocks={b.blocks} />
                </blockquote>
              </CopyBlock>
            );
          case "table":
            return (
              <div key={i} className="md-table">
                <table>
                  <thead>
                    <tr>
                      {b.head.map((c, j) => (
                        <th key={j}>
                          <Inl inl={c} />
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((r, j) => (
                      <tr key={j}>
                        {r.map((c, k) => (
                          <td key={k}>
                            <Inl inl={c} />
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "hr":
            return <hr key={i} />;
        }
      })}
    </>
  );
}
