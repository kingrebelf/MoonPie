/** The schedule notification feed: a bell with the unread count, and a drawer to read and clear them. */
import { useState } from 'react';
import { Link } from 'react-router';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import { Bell, CheckCheck, CircleAlert, CircleCheck, Info } from 'lucide-react';
import { Button, Drawer, EmptyState, EmptyQueue, useToast } from '@moonpie/ui';
import { api, setQueryData } from '../../api';
import type { ScheduleNotification, ScheduleNotificationList } from '../../api';
import { formatAgo } from '@moonpie/ui/schedules';
import { KEYS } from './useSchedules';

const LEVEL_ICON = { success: CircleCheck, failure: CircleAlert, info: Info } as const;

export function NotificationBell({ feed, nowMs }: { feed: ScheduleNotificationList | undefined; nowMs: number }) {
  const [open, setOpen] = useState(false);
  const toast = useToast();
  const unread = feed?.unread ?? 0;

  const markRead = async (ids?: string[]): Promise<void> => {
    if (!feed) return;
    const at = nowMs / 1000;
    const pick = (n: ScheduleNotification): boolean => n.read_at === null && (!ids || ids.includes(n.id));
    const marked = feed.notifications.filter(pick).length;
    setQueryData(KEYS.notifications, { notifications: feed.notifications.map((n) => (pick(n) ? { ...n, read_at: at } : n)), unread: Math.max(0, feed.unread - marked) });
    try {
      await api.schedules.markRead(ids);
    } catch (e) {
      setQueryData(KEYS.notifications, feed);
      toast.error('Could not mark as read', e instanceof Error ? e.message : undefined);
    }
  };

  return (
    <>
      <Button
        variant="outline"
        className={clsx('sc-bell', unread > 0 && 'has-unread')}
        icon={<Bell size={16} className="sc-bell__icon" aria-hidden />}
        onClick={() => setOpen(true)}
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
      >
        <span className="sc-bell__text">Notifications</span>
        <AnimatePresence>
          {unread > 0 && (
            <motion.span key={unread} className="sc-bell__count mp-num" initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.4, opacity: 0 }} aria-hidden>
              {unread > 99 ? '99+' : unread}
            </motion.span>
          )}
        </AnimatePresence>
      </Button>
      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        title="Schedule notifications"
        width={440}
        footer={unread > 0 ? <Button icon={<CheckCheck size={16} />} onClick={() => void markRead()}>Mark all as read</Button> : undefined}
      >
        {!feed || feed.notifications.length === 0 ? (
          <EmptyState compact illustration={<EmptyQueue />} artWidth={170} title="Nothing to tell yet" description="Runs that match a schedule's “Tell me” rule show up here." />
        ) : (
          <ul className="sc-notes">
            {feed.notifications.map((n) => {
              const Icon = LEVEL_ICON[n.level];
              return (
                <li key={n.id} className={clsx('sc-note', `sc-note--${n.level}`, n.read_at === null && 'is-unread')}>
                  <Icon size={18} className="sc-note__icon" aria-hidden />
                  <div className="sc-note__body">
                    <Link to={n.link} className="sc-note__title" onClick={() => { setOpen(false); if (n.read_at === null) void markRead([n.id]); }}>{n.title}</Link>
                    <p className="sc-note__text">{n.body}</p>
                    <span className="sc-note__time">{formatAgo(nowMs - n.created_at * 1000)}</span>
                  </div>
                  {n.read_at === null && <button type="button" className="sc-note__read" onClick={() => void markRead([n.id])}>Mark read<span className="mp-sr-only">: {n.title}</span></button>}
                </li>
              );
            })}
          </ul>
        )}
      </Drawer>
    </>
  );
}
