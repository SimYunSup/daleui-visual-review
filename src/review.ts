export type StoryStatus = "changed" | "added" | "removed" | "error";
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

export interface ReviewStory {
  id: string;
  status: StoryStatus;
  images: ImageVariant[];
  error?: string;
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
}

export interface ReviewBuild extends BuildManifest {
  decisions: Record<string, ReviewDecision>;
  reviews: BuildReview[];
}
