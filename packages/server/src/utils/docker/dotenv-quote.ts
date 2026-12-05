/**
 * Writing a value into a `KEY=value` line that dotenv (16.x, see its `LINE`
 * regex) reads back unchanged.
 *
 * Unquoted, dotenv ends a value at the first `#` or line break, trims it, and
 * strips a pair of quotes around it. A value that none of that touches is
 * written as it is, so existing env strings stay byte for byte the same.
 * Anything else is wrapped in single quotes, or in backticks when it holds a
 * single quote: dotenv keeps both literally, line breaks included (double
 * quotes would turn `\n` into a line break). A value that holds both, or that
 * ends in a backslash (dotenv would read `\'` as an escaped quote and run on
 * into the next line), has no form dotenv reads back: `null`, and the caller
 * refuses it rather than write a cut-down value.
 *
 * dotenv turns every CR or CRLF into LF before it parses, quoted or not, so a
 * CRLF value comes back with LF line ends.
 */
export const dotenvValueNeedsQuotes = (value: string) =>
	/[\r\n#]/.test(value) || /^['"`]/.test(value) || value !== value.trim();

export const quoteDotenvValue = (value: string): string | null => {
	if (!dotenvValueNeedsQuotes(value)) return value;
	if (value.endsWith("\\")) return null;
	if (!value.includes("'")) return `'${value}'`;
	if (!value.includes("`")) return `\`${value}\``;
	return null;
};

/** Why `quoteDotenvValue` returned null, for an error that never shows the value. */
export const UNQUOTABLE_DOTENV_VALUE =
	"spans lines or holds a #, a leading quote or edge spaces, and also holds both ' and ` (or ends with \\), so dotenv cannot read it back whole";
