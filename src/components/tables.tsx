import type { ReactNode } from "react";

/**
 * Semantic table replacing the former data grid: real <table> markup,
 * caption + scoped headers for screen readers, horizontal scroll on
 * narrow screens instead of a canvas grid.
 */
export function DataTable({
  caption,
  columns,
  rows,
  empty,
}: {
  caption: string;
  columns: string[];
  rows: ReactNode[][];
  empty: string;
}) {
  if (rows.length === 0) {
    return <p className="rounded-xl border border-line bg-bg px-4 py-6 text-muted">{empty}</p>;
  }
  return (
    <div
      className="overflow-x-auto rounded-xl border border-line"
      tabIndex={0}
      role="region"
      aria-label={`${caption} (scrollable table)`}
    >
      <table className="w-full min-w-[32rem] border-collapse text-left text-base">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr className="bg-bg">
            {columns.map((column) => (
              <th
                key={column}
                scope="col"
                className="border-b border-line px-3 py-2.5 font-semibold text-muted"
              >
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex} className="border-b border-line last:border-b-0">
              {row.map((cell, cellIndex) =>
                cellIndex === 0 ? (
                  <th key={cellIndex} scope="row" className="break-words px-3 py-2.5 font-medium">
                    {cell}
                  </th>
                ) : (
                  <td key={cellIndex} className="break-words px-3 py-2.5">
                    {cell}
                  </td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
