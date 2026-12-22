import { parse } from "dotenv";

/**
 * Writing a value into a `KEY=value` line that dotenv (16.x, see its `LINE`
 * regex) reads back unchanged.
 *
 * Unquoted, dotenv ends a value at the first `#` or line break, trims it, and
 * strips a pair of quotes around it. A value that none of that touches is
 * written as it is, so existing env strings stay byte for byte the same.
 * Anything else is wrapped in single quotes, backticks or double quotes (the
 * ones the value does not hold first, in that order): the first form dotenv's
 * own `parse` reads back as exactly the value wins (single quotes and
 * backticks keep everything literally; double quotes
 * turn a `\n` / `\r` escape sequence into a line break, and the round trip
 * rules that form out for such a value). Every form, the bare one included,
 * is checked the same way, so nothing is written that dotenv reads back
 * differently.
 *
 * A value that ends in a backslash is never wrapped: inside the file, dotenv
 * would read the backslash and the closing quote as an escaped quote and run
 * on into the next line, which a one-line round trip cannot see. A value with
 * no form that reads back (it holds `'`, `` ` `` and `"`, or ends in a
 * backslash, and needs quoting) is `null`, and the caller refuses it rather
 * than write a cut-down value.
 *
 * dotenv turns every CR or CRLF into LF before it parses, quoted or not, so a
 * CRLF value comes back with LF line ends (the round trip compares it so).
 */
export const dotenvValueNeedsQuotes = (value: string) =>
	/[\r\n#]/.test(value) || /^['"`]/.test(value) || value !== value.trim();

/** What dotenv hands back for `value` at best: its line ends become LF. */
const asDotenvReadsIt = (value: string) => value.replace(/\r\n?/g, "\n");

const readsBackAs = (written: string, value: string) =>
	parse(`K=${written}`).K === asDotenvReadsIt(value);

/** Quote characters the value does not hold come first: they read most plainly. */
const QUOTES = ["'", "`", '"'];

const candidateForms = (value: string) => {
	const quoted = value.endsWith("\\")
		? []
		: [
				...QUOTES.filter((quote) => !value.includes(quote)),
				...QUOTES.filter((quote) => value.includes(quote)),
			].map((quote) => `${quote}${value}${quote}`);
	return dotenvValueNeedsQuotes(value) ? quoted : [value, ...quoted];
};

export const quoteDotenvValue = (value: string): string | null =>
	candidateForms(value).find((written) => readsBackAs(written, value)) ?? null;

/** Why `quoteDotenvValue` returned null, for an error that never shows the value. */
export const UNQUOTABLE_DOTENV_VALUE =
	"spans lines or holds a #, a leading quote or edge spaces, and no quoting keeps it whole (it holds ' and ` and also \" or a \\n or \\r escape, or it ends with \\), so dotenv cannot read it back whole";
