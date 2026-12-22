-- Handing over a single-seat role.
--
-- grant_position() refused a full role ("This position is full (1 of 1 seats
-- occupied)") without saying who held it, and the only way to free the seat was
-- to change the outgoing holder's membership status. Handing President to a
-- successor therefore failed outright from the member page.
--
-- Two changes:
--   1. The refusal names the current holder(s) and says how to proceed.
--   2. A new replace_holders flag lets an admin hand the role over in one step:
--      the outgoing holders' terms end the day before the new term starts
--      (their rows are closed, never rewritten), and each is audited.
--
-- The signature gains a parameter, so the old five-argument function is dropped
-- first. Existing positional callers (approve_application, request decisions)
-- keep working: the new parameter defaults to false, the old behaviour.

drop function if exists public.grant_position(uuid, uuid, date, text, text);

create or replace function public.grant_position(
    target_user     uuid,
    new_position    uuid,
    effective_on    date default current_date,
    fallback_title  text default null,
    reason          text default null,
    replace_holders boolean default false
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
    new_row_id      uuid;
    resolved_title  text;
    previous_title  text;
    seat_limit      integer;
    occupied_seats  integer;
    holder_names    text;
    displaced       record;
    nested boolean := public.audit_context_value('correlation') is not null;
begin
    if not public.is_club_admin() then
        raise exception 'Only a club admin may grant a position.'
            using errcode = '42501';
    end if;

    select title, max_holders
      into resolved_title, seat_limit
      from public.positions
     where id = new_position
     for update;
    resolved_title := coalesce(resolved_title, fallback_title);

    if resolved_title is null then
        raise exception 'A position or a fallback title is required.';
    end if;

    if seat_limit is not null then
        select count(*),
               string_agg(coalesce(u.full_name, 'an unnamed account'), ', '
                          order by ph.started_on)
          into occupied_seats, holder_names
          from public.position_history ph
          left join public.app_users u on u.id = ph.user_id
         where ph.position_id = new_position
           and ph.ended_on is null
           and ph.user_id <> target_user;

        if occupied_seats >= seat_limit and not replace_holders then
            raise exception
                '% is full (% of % seats): currently held by %. Choose "Replace the current holder" to hand it over, or end their membership first.',
                resolved_title, occupied_seats, seat_limit, holder_names
                using errcode = '23514';
        end if;
    end if;

    if not nested then
        perform public.audit_context(reason, null, 'granted', true, target_user);
    end if;

    -- Hand-over: close every other open term in this role so the new holder
    -- fits. Only done when the seat is actually full.
    if seat_limit is not null and replace_holders and occupied_seats >= seat_limit then
        for displaced in
            select ph.id, ph.user_id, ph.started_on, u.full_name
              from public.position_history ph
              left join public.app_users u on u.id = ph.user_id
             where ph.position_id = new_position
               and ph.ended_on is null
               and ph.user_id <> target_user
             for update of ph
        loop
            update public.position_history
               set ended_on = greatest(displaced.started_on, effective_on - 1)
             where id = displaced.id;

            perform public.write_audit(
                action         => 'position.ended',
                category       => 'positions',
                entity_type    => 'member',
                entity_id      => displaced.user_id::text,
                entity_label   => displaced.full_name,
                decision       => 'updated',
                summary        => resolved_title || ' → No position (handed over to '
                                  || coalesce((select full_name from public.app_users
                                                where id = target_user), 'a successor')
                                  || ')',
                reason         => reason,
                member_visible => true,
                before_state   => jsonb_build_object('position', resolved_title),
                after_state    => jsonb_build_object('position', 'none',
                                                     'ended_on', greatest(displaced.started_on, effective_on - 1)),
                related_member => displaced.user_id,
                metadata       => jsonb_build_object('position_history_id', displaced.id,
                                                     'successor', target_user)
            );
        end loop;
    end if;

    select title_snapshot into previous_title
      from public.position_history
     where user_id = target_user and ended_on is null;

    update public.position_history
       set ended_on = greatest(started_on, effective_on - 1)
     where user_id = target_user
       and ended_on is null;

    insert into public.position_history
        (user_id, position_id, title_snapshot, started_on, chapter_year, note, granted_by)
    values (
        target_user, new_position, resolved_title, effective_on,
        public.current_chapter_year(), reason, auth.uid()
    )
    returning id into new_row_id;

    if not nested then
        perform public.write_audit(
            action         => 'position.granted',
            category       => 'positions',
            entity_type    => 'member',
            entity_id      => target_user::text,
            entity_label   => (select full_name from public.app_users where id = target_user),
            decision       => 'granted',
            summary        => coalesce(previous_title, 'No position') || ' → ' || resolved_title,
            reason         => reason,
            member_visible => true,
            before_state   => jsonb_build_object('position', coalesce(previous_title, 'none')),
            after_state    => jsonb_build_object('position', resolved_title,
                                                 'effective_from', effective_on),
            related_member => target_user,
            metadata       => jsonb_build_object('position_history_id', new_row_id,
                                                 'previous_preserved', true,
                                                 'seat_limit', seat_limit,
                                                 'replaced_holders', coalesce(replace_holders and occupied_seats >= seat_limit, false))
        );
    end if;

    return new_row_id;
end;
$$;

revoke all on function public.grant_position(uuid, uuid, date, text, text, boolean) from public, anon;
grant execute on function public.grant_position(uuid, uuid, date, text, text, boolean) to authenticated;
