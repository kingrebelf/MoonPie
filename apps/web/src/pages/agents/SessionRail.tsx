/** The plan panel of the session info rail (SessionPage.tsx → SessionInfo). */
import type { ReactNode } from 'react';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import { ListChecks } from 'lucide-react';
import { ProgressRing } from '@moonpie/ui/charts';
import type { TodoItem } from './lib/reduce';

export function TodoPanel({ todos }: { todos: TodoItem[] }) {
  const done = todos.filter((x) => x.status === 'completed').length;
  const ratio = todos.length ? done / todos.length : 0;
  return (
    <section className="ag-panel ag-todos">
      <h2 className="ag-panel__title">
        <ListChecks size={15} aria-hidden /> Plan
        <span className="mp-grow" />
        {todos.length > 0 && (
          <span className="ag-todos__ring">
            <span className="mp-num">{done}/{todos.length}</span>
            <ProgressRing value={ratio} size={26} thickness={3.2} color={ratio === 1 ? 'var(--mp-ok)' : 'var(--mp-accent)'} ariaLabel="Plan progress" />
          </span>
        )}
      </h2>
      {todos.length === 0 ? (
        <p className="ag-panel__none">No plan. Agents write one for longer tasks; short ones go without.</p>
      ) : (
        <ol className="ag-todos__list">
          <AnimatePresence initial={false}>
            {todos.map((x) => (
              <motion.li key={x.id + x.content} layout className={clsx('ag-todo', `ag-todo--${x.status}`)} initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0 }}>
                <TodoMark state={x.status} />
                <span className="ag-todo__text">{x.content}</span>
                <span className="mp-sr-only">{x.status === 'completed' ? 'done' : x.status === 'in_progress' ? 'in progress' : 'pending'}</span>
              </motion.li>
            ))}
          </AnimatePresence>
        </ol>
      )}
    </section>
  );
}

function TodoMark({ state }: { state: TodoItem['status'] }): ReactNode {
  return (
    <svg className="ag-todo__mark" viewBox="0 0 20 20" width="18" height="18" aria-hidden>
      <circle cx="10" cy="10" r="8" className="ag-todo__ring" />
      {state === 'in_progress' && <circle cx="10" cy="10" r="8" className="ag-todo__spin" pathLength={100} />}
      {state === 'completed' && (
        <>
          <motion.circle cx="10" cy="10" r="8" className="ag-todo__fill" initial={{ scale: 0 }} animate={{ scale: 1 }} transition={{ type: 'spring', stiffness: 520, damping: 22 }} style={{ transformOrigin: '10px 10px' }} />
          <motion.path d="M6 10.4l2.7 2.7L14.2 7.4" className="ag-todo__check" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 0.3, delay: 0.1 }} />
        </>
      )}
    </svg>
  );
}
