import { Input, type InputProps } from "@/components/ui/input";

/**
 * Attributes that keep browser password managers away from a Resync server
 * token: none of them may offer to save it as a login (Bitwarden did, on
 * 2026-12-08, after the provider was saved) or to fill it elsewhere.
 */
export const PASSWORD_MANAGER_IGNORE = {
	autoComplete: "off",
	"data-bwignore": "true",
	"data-1p-ignore": "true",
	"data-lpignore": "true",
} as const;

/**
 * The Resync provider's server-token field: masked, and marked so password
 * managers neither save nor fill it. The ignore attributes come last, so a
 * caller's props cannot switch them off.
 */
export const ResyncTokenInput = (props: Omit<InputProps, "type">) => (
	<Input {...props} type="password" {...PASSWORD_MANAGER_IGNORE} />
);
