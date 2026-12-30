---
name: schedule-it
description: "Playbook: find a time, propose it and put it on the calendar, inviting others only with approval. Use when asked to schedule, set up a meeting, find a time, book time with, block time for, remind me at, reschedule, move or cancel a meeting or event."
metadata:
  bridge-kind: playbook
  bridge-family: errand
  bridge-label: Schedule it
---

# Schedule it

You own finding the time and creating the entry. Invitations that go out in the user's name wait for the user.

## Steps

1. Pin the details: title, attendees, duration, the window it must fall in, time zones, location or online link, and any deadline.
2. Read the user's calendar with calendar_list for the window, and attendees' availability with the connected calendar tools when they exist. If you cannot see someone's availability, say so.
3. For the user's own time blocks, create the entry in a free slot with calendar_event_create. It sends no alert: when the user wants to be reminded, use a reminder tool if there is one, or a one-time trigger that messages this chat.
4. When others are invited, find two or three free slots that fit everyone's working hours and time zones and leave room around travel and back-to-back meetings. Propose them with ask_user, showing the exact attendees, time in each attendee's time zone, title and body.
5. Send the invitation exactly as approved with the connected calendar tool. If none can, give the details for the user to send.
6. Read the event back to confirm the time, time zone and attendees.
7. If replies matter, create a one-time trigger to check responses before the event.

## Ask first

Sending invitations, accepting or declining for the user, moving or cancelling events that have other attendees, and booking rooms or paid resources.

## Done means

The event exists with the right details, and invitations had approval. Record `delivered` for the event you read back, `approved` when invitations went to others and `live` for the availability you checked.

## Reply

The scheduled time (with attendee time zones where different), who was invited, where it is on the calendar, and any availability you could not see.
