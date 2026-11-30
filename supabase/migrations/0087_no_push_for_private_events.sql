-- Private "save the date" events (is_private = true) must never trigger the
-- "New event" push notification to every member (2026-11-30). The trigger now
-- only fires for non-private events.
drop trigger if exists send_push_on_event_insert on public.events;
create trigger send_push_on_event_insert
after insert on public.events
for each row
when (not new.is_private)
execute function public.trg_send_push_on_notice_or_event();
