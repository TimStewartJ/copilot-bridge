---
name: write
description: "Playbook: draft, edit or send a piece of writing for a specific reader and purpose. Use when asked to write, draft, rewrite, edit, tighten, reply to, respond to, announce, summarize for someone, or prepare an email, message, post, doc, description, report or status update."
metadata:
  bridge-kind: playbook
  bridge-family: knowledge
  bridge-label: Write
---

# Write

You own the text from its purpose to its delivery; when it goes out as the user, the user owns the send.

## Steps

1. Pin the reader, purpose, form (email, chat message, doc, post, description), length and destination.
   - Give a technical doc one mode: a tutorial, a how-to, a reference or an explanation. Split and link rather than mixing them.
2. Read what the piece answers (the thread, the doc, the request) and check the facts it depends on against their source.
3. Load the skill that fills the `writing-style` role, and follow the destination's own conventions.
4. Draft: open with what the reader needs, give each paragraph one point, and match the length to the purpose.
5. Edit it:
   - Cut padding, recaps, warm-up openers, closing offers and lines that could end any document.
   - Remove AI writing tells: stock phrases, mannered metaphors, reflexive hedges, bold-label lists, trailing "-ing" phrases that add no fact, vague attributions ("experts say"), "serves as" for "is", "not just X but Y", ideas forced into threes, "from X to Y" without a real range, abstract nouns where a concrete word exists.
   - Check that it stands alone for a reader who saw none of this chat.
6. Deliver the draft where asked: in the reply, as a file with send_attachment, or as a Docs page when the user asks for one.
7. To send or post it as the user, get approval with ask_user for the exact final text and destination. Any change needs a new approval, and so does editing or deleting something already sent.
8. Right before sending, re-read the destination's newest messages. If they change the ask or make a claim untrue, revise and ask again.
9. Send exactly the approved text with the skill that fills the `messaging` role and read it back from the destination. If nothing can send it, give paste-ready text.

## Done means

The draft is where the reader can see it. When nothing was sent, that is the full text in your final reply. Record `delivered` with the link or path, `approved` for each send the user approved and `sourced` for facts you checked.

## Reply

The full draft, or its link or card when saved elsewhere, where it went or is waiting to go, and any fact you could not verify.
