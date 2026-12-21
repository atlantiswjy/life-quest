import type { Bucket } from "../../shared/types";
import { bucketColorClass, cn } from "../utils";

export function BucketBadge({ bucket, subtle }: { bucket?: Bucket; subtle?: boolean }) {
  if (!bucket) return null;
  return (
    <span
      className={cn(
        "chip",
        bucketColorClass(bucket.color),
        subtle ? "bg-transparent" : "bucket-bg",
      )}
    >
      <span className={`bucket-dot bucket-solid ${bucketColorClass(bucket.color)}`} />
      {bucket.name}
    </span>
  );
}