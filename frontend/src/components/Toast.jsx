import React from 'react';
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import { motion } from 'framer-motion';

// Transient success/error/warning/info notification. Floats fixed at the top-right
// (see .toast in index.css) so showing it never shifts the page layout.
// Props:
//   message – { type: 'success' | 'error' | 'warning' | 'info', text: string } | null
const Toast = ({ message }) => {
  if (!message) return null;
  const type = message.type || 'success';

  const palette = {
    error: { bg: 'rgba(239, 68, 68, 0.1)', color: 'var(--error)', border: 'rgba(239, 68, 68, 0.2)', icon: AlertCircle },
    warning: { bg: 'rgba(251, 191, 36, 0.1)', color: 'var(--warning)', border: 'rgba(251, 191, 36, 0.2)', icon: AlertCircle },
    info: { bg: 'rgba(34, 211, 238, 0.1)', color: 'var(--accent)', border: 'rgba(34, 211, 238, 0.2)', icon: CheckCircle2 },
    success: { bg: 'rgba(16, 185, 129, 0.1)', color: 'var(--success)', border: 'rgba(16, 185, 129, 0.2)', icon: CheckCircle2 }
  };

  const p = palette[type] || palette.success;
  const Icon = p.icon;

  return (
    <motion.div
      initial={{ opacity: 0, y: -12, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.18, ease: 'easeOut' }}
      role="status"
      aria-live="polite"
      className="glass toast"
      style={{
        // Solid card underlay keeps the text readable over whatever is beneath.
        background: `linear-gradient(${p.bg}, ${p.bg}), var(--card-bg)`,
        color: p.color,
        border: `1px solid ${p.border}`
      }}
    >
      <Icon size={20} />
      <strong>{message.text}</strong>
    </motion.div>
  );
};

export default Toast;
