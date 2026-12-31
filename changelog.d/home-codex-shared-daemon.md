### Fixed
- Home and pane Chat keep showing a Codex conversation run on Codex's shared app-server daemon while a turn is still streaming, instead of falling back to the terminal; a thread switch, a new Codex process or another daemon connection still drops the old history.
- Home tells a failed history request, a pane with no readable history and a lost connection apart, and marks a message whose delivery is not proven as "Delivery unconfirmed" with copy and dismiss only, never a resend.
