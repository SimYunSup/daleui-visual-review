// "unchanged" stories are listed only when they introduce accessibility violations.
export type StoryStatus =
  "changed" | "added" | "removed" | "error" | "unchanged";
export type ImageVariant = "expected" | "actual" | "diff";
export type Decision = "approved" | "rejected";
export type BuildReviewDecision = "approved" | "changes_requested";

export interface ReviewDecision {
  decision: Decision;
  reviewer: string;
  at: string;
}

export interface BuildReview {
  reviewer: string;
  decision: BuildReviewDecision;
  at: string;
}

export interface A11yViolation {
  id: string;
  impact: "minor" | "moderate" | "serious" | "critical" | null;
  help: string;
  helpUrl: string;
  nodes: number;
}

export interface StoryA11y {
  violations: A11yViolation[];
  /** Rule IDs absent from the baseline capture of the same story (all of them for a new story). */
  newViolations: string[];
}

export interface ReviewStory {
  id: string;
  status: StoryStatus;
  images: ImageVariant[];
  error?: string;
  /** Absent when axe did not run on this capture (e.g. skipped by affected capture). */
  a11y?: StoryA11y;
}

export interface BuildSummary {
  id: string;
  pr: number;
  title: string;
  sha: string;
  baseline: string;
  createdAt: string;
  counts: Record<StoryStatus | "unchanged", number>;
}

export interface BuildManifest extends BuildSummary {
  stories: ReviewStory[];
  /** The build's Storybook is published under `builds/<id>/storybook/`. */
  storybook?: boolean;
}

export interface ReviewBuild extends BuildManifest {
  decisions: Record<string, ReviewDecision>;
  reviews: BuildReview[];
}
