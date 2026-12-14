import React from 'react';

const PAGE_SIZES = [25, 50, 100];

export default function Pager({ page, pageSize, total, totalPages, onPage, onPageSize }) {
  if (!total) return null;
  const first = (page - 1) * pageSize + 1;
  const last = Math.min(total, page * pageSize);
  return (
    <div className="pager">
      <span className="muted small">
        {first}–{last} of {total}
      </span>
      <div className="pager-actions">
        {onPageSize && (
          <select
            className="compact-select"
            value={pageSize}
            onChange={(event) => onPageSize(Number(event.target.value))}
            aria-label="Rows per page"
          >
            {PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                {size} per page
              </option>
            ))}
          </select>
        )}
        <button type="button" className="btn ghost small" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Previous
        </button>
        <span className="muted small">
          Page {page} of {totalPages}
        </span>
        <button type="button" className="btn ghost small" disabled={page >= totalPages} onClick={() => onPage(page + 1)}>
          Next
        </button>
      </div>
    </div>
  );
}
