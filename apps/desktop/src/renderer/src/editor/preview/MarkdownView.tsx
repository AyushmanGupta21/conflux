import * as React from "react";
import { ImageOff } from "lucide-react";
import { classifyHref, classifyImageSrc, type Block, type HrefKind, type Inline } from "./markdown";

export interface MarkdownViewProps {
  blocks: Block[];
  /** Workspace-relative path of the document, for resolving relative links. */
  documentPath: string;
  onLink: (target: HrefKind) => void;
}

/**
 * Renders a parsed Markdown AST as React elements. Every string reaches the DOM as a text
 * node (React escapes it), so raw HTML in the source is shown, never interpreted; there is
 * no `dangerouslySetInnerHTML` anywhere in the preview.
 */
export function MarkdownView({ blocks, documentPath, onLink }: MarkdownViewProps): JSX.Element {
  const ctx: RenderCtx = { documentPath, onLink };
  return <>{renderBlocks(blocks, ctx, false)}</>;
}

interface RenderCtx {
  documentPath: string;
  onLink: (target: HrefKind) => void;
}

function renderBlocks(blocks: Block[], ctx: RenderCtx, tightList: boolean): React.ReactNode[] {
  return blocks.map((block, index) => renderBlock(block, ctx, tightList, index));
}

function renderBlock(block: Block, ctx: RenderCtx, tightList: boolean, key: number): React.ReactNode {
  switch (block.type) {
    case "heading": {
      const Tag = `h${block.level}` as const;
      return (
        <Tag key={key} id={block.id} data-line={block.line}>
          {renderInlines(block.children, ctx)}
        </Tag>
      );
    }
    case "paragraph":
      // Paragraphs directly inside a tight list item render without the <p> margin.
      return tightList ? (
        <span key={key} className="md-tight" data-line={block.line}>
          {renderInlines(block.children, ctx)}
        </span>
      ) : (
        <p key={key} data-line={block.line}>
          {renderInlines(block.children, ctx)}
        </p>
      );
    case "code":
      return (
        <div key={key} className="md-code" data-line={block.line}>
          {block.lang ? (
            <span className="md-code-lang" aria-label={`Language: ${block.lang}`}>
              {block.lang}
            </span>
          ) : null}
          <pre>
            <code>{block.text}</code>
          </pre>
        </div>
      );
    case "blockquote":
      return (
        <blockquote key={key} data-line={block.line}>
          {renderBlocks(block.children, ctx, false)}
        </blockquote>
      );
    case "hr":
      return <hr key={key} data-line={block.line} />;
    case "list": {
      const items = block.items.map((item, i) => (
        <li key={i} data-line={item.line} className={item.checked === null ? undefined : "md-task"}>
          {item.checked === null ? null : (
            <input type="checkbox" checked={item.checked} disabled aria-label={item.checked ? "Done" : "Not done"} readOnly />
          )}
          {renderBlocks(item.children, ctx, block.tight)}
        </li>
      ));
      return block.ordered ? (
        <ol key={key} data-line={block.line} start={block.start === 1 ? undefined : block.start}>
          {items}
        </ol>
      ) : (
        <ul key={key} data-line={block.line}>
          {items}
        </ul>
      );
    }
    case "table":
      return (
        <div key={key} className="md-table" data-line={block.line}>
          <table>
            <thead>
              <tr>
                {block.header.map((cell, c) => (
                  <th key={c} style={block.align[c] ? { textAlign: block.align[c]! } : undefined}>
                    {renderInlines(cell, ctx)}
                  </th>
                ))}
              </tr>
            </thead>
            {block.rows.length > 0 ? (
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, c) => (
                      <td key={c} style={block.align[c] ? { textAlign: block.align[c]! } : undefined}>
                        {renderInlines(cell, ctx)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            ) : null}
          </table>
        </div>
      );
  }
}

function renderInlines(nodes: Inline[], ctx: RenderCtx): React.ReactNode[] {
  return nodes.map((node, index) => renderInline(node, ctx, index));
}

function renderInline(node: Inline, ctx: RenderCtx, key: number): React.ReactNode {
  switch (node.type) {
    case "text":
      return node.value;
    case "em":
      return <em key={key}>{renderInlines(node.children, ctx)}</em>;
    case "strong":
      return <strong key={key}>{renderInlines(node.children, ctx)}</strong>;
    case "del":
      return <del key={key}>{renderInlines(node.children, ctx)}</del>;
    case "code":
      return <code key={key}>{node.value}</code>;
    case "br":
      return <br key={key} />;
    case "image": {
      const image = classifyImageSrc(node.src);
      if (image.kind === "inline") return <img key={key} src={image.src} alt={node.alt} title={node.title ?? undefined} />;
      return (
        <span key={key} className="md-image-placeholder" title={image.reason} data-testid="md-image-placeholder">
          <ImageOff aria-hidden="true" />
          <span>{node.alt || "Image"}</span>
        </span>
      );
    }
    case "link": {
      const target = classifyHref(node.href, ctx.documentPath);
      const children = renderInlines(node.children, ctx);
      if (target.kind === "blocked") {
        return (
          <span key={key} className="md-link-blocked" title={target.reason} data-testid="md-link-blocked">
            {children}
          </span>
        );
      }
      // No href: the webview never navigates or opens a window on its own (middle-click,
      // Ctrl+click). Every activation goes through onLink, which confirms external links and
      // opens workspace files in the editor.
      return (
        <a
          key={key}
          title={node.title ?? (target.kind === "workspace" ? target.path : target.kind === "external" ? target.url : undefined)}
          data-link-kind={target.kind}
          role="link"
          tabIndex={0}
          onClick={(event) => {
            event.preventDefault();
            ctx.onLink(target);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              ctx.onLink(target);
            }
          }}
        >
          {children}
        </a>
      );
    }
  }
}
