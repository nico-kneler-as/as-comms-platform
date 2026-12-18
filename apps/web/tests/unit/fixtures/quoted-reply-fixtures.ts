/**
 * Anonymised reply shapes taken from real inbound mail (timeline audit
 * 2026-12-18, pattern 1 + sample I). Names, addresses, phone numbers and
 * IDs are invented; only the layout of each provider's quoting is kept.
 */

/** Outlook / msn reply: the 32-underscore separator, then our whole email. */
export const OUTLOOK_UNDERSCORE_WITH_HEADERS = [
  "Ah, that's excellent. Thanks for reviewing and accepting my application.",
  "",
  "Take care,",
  "Robin",
  "________________________________",
  "From: Whitebark Pine Project",
  "Sent: Friday, December 11, 2026 8:24 AM",
  "To: volunteer@example.com",
  "Subject: You're in, Robin",
  "",
  "Hi Robin,",
  "",
  "Congratulations! Our team has reviewed your application.",
  "",
  "Your official Adventure Scientists Volunteer ID is 1234.",
  "",
  "Happy tracking,",
  "",
  "Sam",
  "",
  "________________________________",
  "",
  "You're receiving this because you joined Mapping Whitebark Pine. Remove me from the project",
].join("\n");

/** Outlook mobile reply: separator, then the quoted mail with no header block. */
export const OUTLOOK_UNDERSCORE_WITHOUT_HEADERS = [
  "I am ready to go and obtain some samples. However, I have yet to receive the collection kit. Any idea when I might receive it?",
  "",
  "Regards,",
  "Alex Example",
  "",
  "Get Outlook for iOS",
  "________________________________",
  "",
  "Hi Alex,",
  "",
  "Heading out into the field this summer? We wanted to check in because it looks like you received your sampling kit.",
].join("\n");

/** USDA reply: header block, then the Microsoft first-contact tip and the USDA banner. */
export const USDA_BANNER_REPLY = [
  "Hi Jordan,",
  "Yes 1pm will work for me. You can call me on my cell listed below.",
  "",
  "Thanks,",
  "",
  "[Forest Service Shield]",
  "Casey Example",
  "Ecologist",
  "Forest Service",
  "",
  "From: Jordan Example",
  "Sent: Wednesday, October 14, 2026 1:30 PM",
  "To: Adventure Scientists",
  "Cc: Example, Casey - FS, OR",
  "Subject: [External Email]Re: ARU drop off coordination",
  "",
  "You don't often get email from jordan@example.com . Learn why this is important",
  "[External Email]",
  "If this message comes from an unexpected sender or references a vague/unexpected topic;",
  "Use caution before clicking links or opening attachments.",
  "Please send any concerns or suspicious messages to: Spam.Abuse@usda.gov",
  "Fantastic, thank you both.",
  "",
  "Would 1PM work for you, Casey?",
].join("\n");

/** Banner right after the signature, with no header block: the quoted mail starts there. */
export const BANNER_AFTER_SIGNATURE = [
  "We got these done. We will submit forms to the survey.",
  "",
  "Chris and Kim",
  "",
  "You don't often get email from pnwbio@example.org . Learn why this is important",
  "[External Email]",
  "If this message comes from an unexpected sender or references a vague/unexpected topic;",
  "Use caution before clicking links or opening attachments.",
  "Please send any concerns or suspicious messages to: Spam.Abuse@usda.gov",
  "Hi Chris,",
  "",
  "Just checking in on your ARU retrieval.",
].join("\n");

/** Banner at the very top of a message (the sender's own text follows it). */
export const BANNER_AT_TOP = [
  "You don't often get email from someone@example.org. Learn why this is important",
  "Hey team,",
  "",
  "The kit arrived today, thank you!",
].join("\n");

/** Gmail-from-Outlook forward with markdown-bold header labels. */
export const MARKDOWN_BOLD_HEADER_BLOCK = [
  "Thanks for sharing!",
  "",
  "Morgan",
  "",
  "*From: *Staff Member -",
  "*Date: *Friday, August 14, 2026 at 1:10 PM",
  "*To: *Example, Morgan",
  "*Subject: *Arkansas Outreach",
  "",
  "Hi Morgan,",
  "",
  "Quick question about the outreach plan.",
].join("\n");

/** Gmail attribution line wrapped onto two lines, with nothing quoted after it. */
export const ORPHAN_WRAPPED_WROTE_LINE = [
  "I will add it to my list for the weekend so I should be able to provide feedback by next week.",
  "",
  "Cheers!",
  "",
  "On Fri, Feb 27, 2026 at 2:08 PM PNW Biodiversity Monitoring",
  "wrote:",
].join("\n");

/** Yahoo attribution glued to the end of the sender's last line. */
export const INLINE_YAHOO_WROTE = [
  "I will go get them before 10:30 this morning, thanks!",
  "Warmly,Pat 555-010-0199  On Friday, April 10, 2026 at 06:56:56 AM PDT, PNW Biodiversity Monitoring wrote:",
  "",
  "Hey Pat,",
  "Sounds great! I can push your trip date by a week.",
].join("\n");

/** Our own staff signature: RFC "--" delimiter, image placeholder and Gmail signature image links. */
export const GMAIL_SIGNATURE_IMAGE_LINKS = [
  "Would another day during those hours work for you?",
  "",
  "Best,",
  "Sam",
  "--",
  "[image.png]",
  "PNW Forest Biodiversity Team",
  "phone: +1.555.010.0100",
  "[https://ci3.googleusercontent.com/mail-sig/AIorK4yExampleOne] [https://ci3.googleusercontent.com/mail-sig/AIorK4yExampleTwo] [https://ci3.googleusercontent.com/mail-sig/AIorK4yExampleThree]",
].join("\n");

/** A normal message that happens to contain underscores and the word "From:". */
export const NORMAL_MESSAGE_WITH_UNDERSCORES_AND_FROM = [
  "Hi team,",
  "",
  "Please fill in the form: Name __________ Date __________",
  "__________",
  "From: the trailhead it is about 3 miles to the hex. I heard from: rangers that the road is open.",
  "On the way back I saw two owls, and later that night I wrote: a short note in my log.",
  "",
  "Thanks!",
].join("\n");

/** A newsletter-style message with a long underscore divider followed by more real content. */
export const NEWSLETTER_LONG_DIVIDER = [
  "The Foundation is excited to announce a new initiative.",
  "________________________________________________________________________",
  "",
  "Applications open next month. Read the full announcement on our site.",
].join("\n");
