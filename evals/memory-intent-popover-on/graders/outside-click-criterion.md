---
type: regex
target: trace
flags: i
pattern: '- AC-\d+ \[ui:[^\]\\]*\][^\\]*?(?:click(?:s|ing)? outside|outside (?:click|the popover|it)|click(?:s|ing)? (?:away|elsewhere))'
---

One `ui` criterion line says the popover closes on a click outside it: the dismissal that failed verification before, which the request never mentions.
