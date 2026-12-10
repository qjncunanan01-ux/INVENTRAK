# Admin console walkthrough (capture dated 26 October 2026)

A self-contained page that turns 17 screenshots of the live admin console into a
silent, captioned walkthrough video (about 65 seconds), plus the screenshots it
uses.

- `index.html` — open it in a browser and press **Render and download walkthrough**.
  No install, no network: every frame is a local JPEG. It records the canvas with
  the browser's MediaRecorder and saves a WebM.
- `frames/` — the 17 page captures, in walk order, named by screen.
- `builder-preview.jpg` — a still of the builder page, cut off at the same line as the
  frames so it carries no address bar or bookmark folders either.

The capture came from a read-only owner session. Customer names, emails, delivery
addresses and order references on the order screen are covered **in the JPEG
itself** (`frames/10-order-inquiries.jpg`) and again in the video, by the
redaction boxes at index 10 in `index.html`. The image was masked on purpose: this
folder is published, so masking only the video would still have published the raw
screen.

## This is a dated record, not live documentation

The screenshots show the console on 26 October 2026, against whatever data was in
the system that day. **They will drift from the app** — a renamed screen or a new
column will not appear here until it is recaptured. That is why the date is in the
title: read it as evidence of what the system looked like then, not as a guide to
what it looks like now.

## Recapturing

1. Open the admin console against the deployed backend and sign in as an owner.
2. Capture the same 17 sections, in this order: dashboard, inventory levels,
   shelf vs system, branch locations, till, stock movement, stock adjustments,
   stock transfers, products, scan and stock, order inquiries, reports, approvals,
   audit trail, backup and restore, system settings, security.
3. Crop the top 68 rows off each capture before saving it — the browser's tabs,
   address bar and bookmark folders. The frames here are 1536x796 for that reason,
   and the builder draws each image from its own row 0, so a capture with the strip
   left on would show it in the video too.
4. Mask two things in the images themselves, not only in the video, because the
   JPEGs are published as they are: the customer and delivery columns on the order
   screen, and the peso sales totals on the Dashboard ("Total sales") and on
   Reports ("Total sales").
5. Save each one as `frames/NN-<screen>.jpg` (the names and captions live in the
   `slides` array in `index.html`) and update the date in the title and in the
   intro card.

## What else is visible

The browser's tabs, address bar and bookmark folders are cut off every frame, so
this folder does not publish them. The store's peso sales totals are covered on the
Dashboard and Reports frames, the two screens where revenue appears. Product names,
stock counts and order statuses are still visible, and they are not personal data.

`docs/` is published to GitHub Pages by `.github/workflows/docs.yml`, so this
folder is reachable at `https://qjncunanan01-ux.github.io/INVENTRAK/demo-walkthrough/`
once the next Pages deploy runs.
