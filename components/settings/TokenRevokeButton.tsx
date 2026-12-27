/** Revoke action of one row of the token list; its accessible name carries the token name. */
export function TokenRevokeButton({
  label,
  tokenName,
  onClick,
}: {
  label: string;
  tokenName: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`${label}: ${tokenName}`}
      className="shrink-0 inline-flex items-center min-h-6 px-1 text-xs text-red-400 hover:text-red-300 transition-colors"
    >
      {label}
    </button>
  );
}
