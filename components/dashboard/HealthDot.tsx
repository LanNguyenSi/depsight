// Failure-rate level of a CI workflow, kept apart from the CI tab so that the
// markup can be rendered in node tests (the tab loads its rows in effects).

export type FailLevel = 'high' | 'elevated' | 'low';

/** The thresholds shared by the dot and the failure rate text beside it. */
export function failLevel(failRatePct: number): FailLevel {
  return failRatePct > 20 ? 'high' : failRatePct > 10 ? 'elevated' : 'low';
}

const DOT_COLORS: Record<FailLevel, string> = {
  high: 'bg-red-500',
  elevated: 'bg-yellow-500',
  low: 'bg-green-500',
};

function Dot({ level }: { level: FailLevel }) {
  return <span aria-hidden="true" className={`inline-block w-2 h-2 rounded-full ${DOT_COLORS[level]}`} />;
}

export function HealthDot({ failRatePct, labels }: { failRatePct: number; labels: Record<FailLevel, string> }) {
  const level = failLevel(failRatePct);
  return (
    <>
      <Dot level={level} />
      <span className="sr-only">{labels[level]}</span>
    </>
  );
}

export function HealthLegend({ labels }: { labels: Record<FailLevel, string> }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 mb-2 text-xs text-gray-400">
      {(['low', 'elevated', 'high'] as const).map((level) => (
        <li key={level} className="flex items-center gap-1.5">
          <Dot level={level} />
          {labels[level]}
        </li>
      ))}
    </ul>
  );
}
