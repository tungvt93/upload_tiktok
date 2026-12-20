import React, { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X, Link, Save } from 'lucide-react';

// Bulk "Set proxy" popup: paste many proxies (one per line) and assign them
// to the selected profiles. Proxies are spread round-robin across profiles.
const SetProxyModal = ({ isOpen, onClose, selectedCount, onSubmit }) => {
  const [text, setText] = useState('');

  useEffect(() => {
    if (isOpen) setText('');
  }, [isOpen]);

  const proxies = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const handleSubmit = () => {
    if (proxies.length === 0) return;
    onSubmit(proxies);
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="modal-backdrop"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 12, scale: 0.98 }}
            className="glass modal-card modal-card--md"
            style={{ maxWidth: '560px', display: 'flex', flexDirection: 'column' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div>
                <h3 className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Link size={18} color="#60a5fa" />
                  Set proxy ({selectedCount} profile)
                </h3>
                <p className="modal-subtitle">
                  Mỗi dòng một proxy (dạng http://user:pass@host:port). Proxy sẽ được chia đều
                  lần lượt cho các profile đã chọn.
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="modal-close"
                aria-label="Đóng modal set proxy"
              >
                <X size={18} />
              </button>
            </div>

            <div style={{ margin: '12px 0' }}>
              <textarea
                className="input input-compact"
                rows={10}
                autoFocus
                style={{ width: '100%', resize: 'vertical', fontFamily: 'monospace' }}
                placeholder={'http://user:pass@1.2.3.4:8080\nhttp://user:pass@5.6.7.8:8080'}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: '12px', borderTop: '1px solid var(--border)' }}>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                {proxies.length > 0
                  ? `${proxies.length} proxy → ${selectedCount} profile${proxies.length < selectedCount ? ' (proxy được lặp lại vòng tròn)' : ''}`
                  : 'Chưa nhập proxy nào'}
              </span>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button type="button" className="btn btn-secondary" onClick={onClose}>
                  Hủy
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleSubmit}
                  disabled={proxies.length === 0 || selectedCount === 0}
                  style={{ display: 'flex', alignItems: 'center', gap: '6px' }}
                >
                  <Save size={15} />
                  Submit
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

export default SetProxyModal;
