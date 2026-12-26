const month = new Intl.DateTimeFormat("en", { month: "short", year: "numeric", timeZone: "UTC" });
const day = new Intl.DateTimeFormat("en", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

/** "May 2026", from a post's "2026-05-17". */
export const formatMonth = (date: string) => month.format(new Date(date));

/** "May 17, 2026". */
export const formatDay = (date: string) => day.format(new Date(date));
