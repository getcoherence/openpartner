import { Fragment, type CSSProperties } from 'react';
import { parseDescription, type DescriptionLine } from './description.js';

function Line({ line }: { line: DescriptionLine }) {
  return (
    <>
      {line.map((s, i) =>
        s.bold ? <strong key={i} style={{ fontWeight: 600 }}>{s.text}</strong> : <Fragment key={i}>{s.text}</Fragment>,
      )}
    </>
  );
}

/**
 * A program's marketplace description with its bold text and bullet lists
 * shown (lib/description.ts). Elements only: the text is never set as HTML.
 */
export function ProgramDescription({ text, style }: { text: string; style?: CSSProperties }) {
  const blocks = parseDescription(text);
  return (
    <div style={style}>
      {blocks.map((b, i) => {
        const gap = i > 0 ? '1em' : 0;
        return b.kind === 'list' ? (
          <ul key={i} style={{ margin: `${gap} 0 0`, paddingLeft: '1.2em', listStyle: 'disc' }}>
            {b.items.map((item, j) => (
              <li key={j} style={{ marginTop: j > 0 ? '0.3em' : 0 }}>
                <Line line={item} />
              </li>
            ))}
          </ul>
        ) : (
          <p key={i} style={{ margin: `${gap} 0 0` }}>
            {b.lines.map((line, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                <Line line={line} />
              </Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}
