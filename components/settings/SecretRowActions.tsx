export interface SecretRowActionsLabels {
  generate: string;
  rotate: string;
  remove: string;
  working: string;
  unavailable: string;
}

interface Props {
  /** Repository the actions act on; part of each button's accessible name. */
  repoName: string;
  configured: boolean;
  /** False when the server has no key material: Generate and Rotate cannot succeed. */
  available: boolean;
  busy: boolean;
  labels: SecretRowActionsLabels;
  onGenerate: () => void;
  onRotate: () => void;
  onRemove: () => void;
}

/**
 * Per-repository actions of the webhook secret list. Generate and Rotate need
 * the server's key material; while it is missing they are disabled with the
 * reason as their title (the API would answer 503). Remove needs no key and
 * stays available.
 */
export function SecretRowActions({
  repoName,
  configured,
  available,
  busy,
  labels,
  onGenerate,
  onRotate,
  onRemove,
}: Props) {
  const sealDisabled = busy || !available;
  const reason = available ? undefined : labels.unavailable;
  const named = (visible: string) => `${visible}: ${repoName}`;
  const rotateText = busy ? labels.working : labels.rotate;
  const generateText = busy ? labels.working : labels.generate;
  if (configured) {
    return (
      <>
        <button
          type="button"
          disabled={sealDisabled}
          title={reason}
          onClick={onRotate}
          aria-label={named(rotateText)}
          className="inline-flex items-center min-h-6 px-1 text-gray-300 hover:text-white disabled:opacity-50 transition-colors"
        >
          {rotateText}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onRemove}
          aria-label={named(labels.remove)}
          className="inline-flex items-center min-h-6 px-1 text-red-400 hover:text-red-300 disabled:opacity-50 transition-colors"
        >
          {labels.remove}
        </button>
      </>
    );
  }
  return (
    <button
      type="button"
      disabled={sealDisabled}
      title={reason}
      onClick={onGenerate}
      aria-label={named(generateText)}
      className="inline-flex items-center min-h-6 px-1 text-blue-400 hover:text-blue-300 disabled:opacity-50 transition-colors"
    >
      {generateText}
    </button>
  );
}
