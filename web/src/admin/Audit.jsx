import React, { useEffect, useState } from 'react';
import { api } from '../api.js';
import { dt } from '../format.js';
import Pager from './Pager.jsx';

export default function Audit({ token }) {
  const [rows, setRows] = useState([]);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [error, setError] = useState('');

  async function load(nextPage = page, nextSize = pageSize) {
    try {
      const data = await api(`/api/admin/audit?page=${nextPage}&pageSize=${nextSize}`, { token });
      setRows(data.rows);
      setPage(data.page);
      setPageSize(data.pageSize);
      setTotal(data.total);
      setTotalPages(data.totalPages);
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }

  useEffect(() => {
    load(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  return (
    <section className="panel">
      <div className="section-title">
        <h3>Admin audit log</h3>
        <button type="button" className="btn ghost small" onClick={() => load()}>
          Refresh
        </button>
      </div>
      {error && <div className="form-error">{error}</div>}
      <div className="audit-list">
        {rows.map((row) => (
          <div className="audit-row" key={row.id}>
            <span className="badge gold">{row.actionType}</span>
            <code className="audit-details">{row.details}</code>
            <span className="muted small">{dt(row.createdAt)}</span>
          </div>
        ))}
        {rows.length === 0 && <p className="muted">No admin actions recorded yet.</p>}
      </div>
      <Pager
        page={page}
        pageSize={pageSize}
        total={total}
        totalPages={totalPages}
        onPage={(next) => load(next)}
        onPageSize={setPageSize}
      />
      <p className="fine-print">
        Balance adjustments, winner overrides, withdrawal approvals, settings changes, voice uploads and broadcasts are all
        recorded here with timestamps.
      </p>
    </section>
  );
}
