# Awning

Light only. No blue. No purple. No dark surface.

Astryx 0.7.16 is the component system. Theme slug `awning`.

## Two measures

Board lines are large: a name and a price. The tape under the board is body type: asks, quotes, rules, ids.

One face: Inter. Prices use tabular figures.

## Color

Paper `#F7F3EE`. Accent is fired clay `#C4622D` and only marks Add, Approve, and Capture. Success is olive and means a real PayPal capture or a live connection. Replay is amber warning and is never success. Danger is brick, for a rule block. Info is the warm neutral, not blue. Links and focus stay on clay or ink.

## Patterns

`BoardLine`, `GapLine`, `TapeLine`, `Money`, `Approval`, `ReplayMark` in `src/ui/patterns.tsx`. They only compose Astryx components.

Approval reads: AI proposes, rules check, owner approves, PayPal confirms.

## Screens

`/` is the three-step loop. `/shop` is the board, with orders, demand, and sandbox under it. `/buy` is a composer and a quote. `/judge` keeps the board on the page while the tour runs.
