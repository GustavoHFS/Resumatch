import React from 'react';
import { IconArrowDown, IconArrowUp } from './Icons';

export const EducationOrderButtons: React.FC<{
  index: number;
  count: number;
  onMove: (delta: -1 | 1) => void;
  buttonClassName?: string;
}> = ({ index, count, onMove, buttonClassName = 'btn-icon' }) => (
  <>
    <button
      type="button"
      className={buttonClassName}
      title="Subir formação"
      aria-label="Subir formação"
      disabled={index === 0}
      onClick={() => onMove(-1)}
    >
      <IconArrowUp size={14} />
    </button>
    <button
      type="button"
      className={buttonClassName}
      title="Descer formação"
      aria-label="Descer formação"
      disabled={index === count - 1}
      onClick={() => onMove(1)}
    >
      <IconArrowDown size={14} />
    </button>
  </>
);
