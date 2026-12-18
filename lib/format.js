const { formatSize, formatMb } = require("./shared/files");
const {
  DAY_IN_SECONDS,
  YEAR_IN_SECONDS,
  DISPLAY_TIME_ZONE,
} = require("../config");

const MINUTE_IN_SECONDS = 60;
const HOUR_IN_SECONDS = 3600;

const UNITS = [
  [DAY_IN_SECONDS, "day"],
  [HOUR_IN_SECONDS, "hour"],
  [MINUTE_IN_SECONDS, "minute"],
];

const TIME_LEFT_UNITS = [[YEAR_IN_SECONDS, "year"], ...UNITS, [1, "second"]];

const largestUnit = (seconds, units = UNITS) =>
  units.find(([size]) => seconds >= size) || units[units.length - 1];

const pluralize = (count, unit) => `${count} ${unit}${count === 1 ? "" : "s"}`;

const timeLeft = (expiresAt) => {
  if (expiresAt === null) return "never";
  const seconds = (expiresAt - Date.now()) / 1000;
  if (!(seconds >= 0)) return "expired";
  let [size, unit] = largestUnit(seconds, TIME_LEFT_UNITS);
  const index = TIME_LEFT_UNITS.findIndex(([s]) => s === size);
  if (
    index > 0 &&
    Math.round(seconds / size) * size >= TIME_LEFT_UNITS[index - 1][0]
  ) {
    [size, unit] = TIME_LEFT_UNITS[index - 1];
  }
  if (unit === "year") {
    const years = (seconds / size).toFixed(1);
    return years === "1.0" ? "1 year" : `${years} years`;
  }
  return pluralize(Math.round(seconds / size), unit);
};

const timeAgo = (date) => {
  const seconds = date ? (Date.now() - date.getTime()) / 1000 : 0;
  if (!(seconds >= MINUTE_IN_SECONDS)) return "just now";
  const [size, unit] = largestUnit(seconds);
  return `${pluralize(Math.floor(seconds / size), unit)} ago`;
};

const dateTime = (date) =>
  date ? date.toLocaleString("en-US", { timeZone: DISPLAY_TIME_ZONE }) : "—";

const describeExpiry = (days) =>
  days === null
    ? { label: "Never", hint: "never expires" }
    : {
        label: pluralize(days, "day"),
        hint: `expires in ${pluralize(days, "day")}`,
      };

const splitCodeSpans = (text) =>
  String(text)
    .split("`")
    .map((part, i) => ({ text: part, code: i % 2 === 1 }));

module.exports = {
  formatSize,
  formatMb,
  timeLeft,
  timeAgo,
  dateTime,
  describeExpiry,
  splitCodeSpans,
};
