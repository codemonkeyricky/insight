import { notAnalysedLines } from "../notAnalysed";

export function NotAnalysedNote({ lenses }: { lenses: Parameters<typeof notAnalysedLines>[0] }) {
  const lines = notAnalysedLines(lenses);
  if (lines.length === 0) return null;
  return (
    <ul className="muted small not-analysed" aria-label="Not analysed">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}
