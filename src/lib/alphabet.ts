/*
  The old Uzbek Latin spelling of a string written in the amended state
  alphabet: ş ç ğ ö → sh ch g' o'.

  In December 2026 the listings feed and the monitoring dashboard began
  sending district names and lot statuses in the new letters ("Qarşi şahri",
  "qabul qiliş"). That is official spelling, not an upstream fault, but the
  sources moved at different times: the sale lots still said "Qarshi shahri"
  and the contracts register is Cyrillic, so one district became two names.
  Measured on 23.12.2026: 48 of 181 districts were not found in the register
  and 119 sale-lot district names matched nothing in the lease feed.

  THE SITE STAYS ON THE OLD SPELLING UNTIL THE OPERATOR SAYS OTHERWISE
  (their decision, 23.12.2026). So a name is converted once, where it enters
  the data layer, and in `?tuman=` for links shared while the new spelling
  was on the site. When the switch is ordered, convert for DISPLAY and keep
  comparing on this form; removing it would split the sources again.

  The apostrophe is the plain ' because that is what the listings feed itself
  used ("Bo'stonliq tumani"), so links saved before December still match.
*/
const OLD_SPELLING: Record<string, string> = {
  ş: "sh",
  Ş: "Sh",
  ç: "ch",
  Ç: "Ch",
  ğ: "g'",
  Ğ: "G'",
  ö: "o'",
  Ö: "O'",
};

export function toOldAlphabet(text: string): string {
  // NFC first: "ş" can also arrive as "s" plus a combining cedilla.
  return text.normalize("NFC").replace(/[şŞçÇğĞöÖ]/g, (c) => OLD_SPELLING[c]);
}
