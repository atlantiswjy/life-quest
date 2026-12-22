import type { Bucket, BucketColor } from "../shared/types";
import {
  BookOpen,
  Car,
  Coffee,
  Cpu,
  Gift,
  Heart,
  Plane,
  Shirt,
  ShoppingBag,
  Sofa,
  Sparkles,
  Wallet,
} from "lucide-react";

export const cn = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(" ");

export const DEFAULT_BUCKET_ID = "general";

export const yuan = (value: number) => `¥${Math.round(value).toLocaleString("zh-CN")}`;

export const parseAmount = (raw: string) => {
  if (raw.trim() === "") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.round(parsed);
};

export const parseWeight = (raw: string) => {
  if (raw.trim() === "") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return null;
  return Math.round(parsed * 10) / 10;
};

export const parsePositiveInt = (raw: string) => {
  if (raw.trim() === "") return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) return null;
  return parsed;
};

export const shardLabel = (value: number) => (value > 0 ? `◆ ${value} 碎片` : "无需碎片");

export const bucketById = (buckets: Bucket[], id: string | null | undefined) =>
  buckets.find((bucket) => bucket.id === id);

export const bucketName = (buckets: Bucket[], id: string | null | undefined) =>
  bucketById(buckets, id)?.name ?? "未知额度池";

export const bucketColorClass = (color: BucketColor) => `bucket-color-${color}`;

export const BUCKET_ICONS = [
  "wallet",
  "shirt",
  "cpu",
  "sofa",
  "book",
  "coffee",
  "car",
  "plane",
  "heart",
  "gift",
  "sparkles",
] as const;

export type BucketIconKey = (typeof BUCKET_ICONS)[number];

export function BucketIcon({
  name,
  size = 18,
  className,
}: {
  name?: string;
  size?: number;
  className?: string;
}) {
  const props = { size, className, strokeWidth: 2.2, "aria-hidden": true as const };
  switch (name) {
    case "shirt":
      return <Shirt {...props} />;
    case "cpu":
      return <Cpu {...props} />;
    case "sofa":
      return <Sofa {...props} />;
    case "book":
      return <BookOpen {...props} />;
    case "coffee":
      return <Coffee {...props} />;
    case "car":
      return <Car {...props} />;
    case "plane":
      return <Plane {...props} />;
    case "heart":
      return <Heart {...props} />;
    case "gift":
      return <Gift {...props} />;
    case "sparkles":
      return <Sparkles {...props} />;
    default:
      return <Wallet {...props} />;
  }
}

export function WishIcon({ bucket, size = 24 }: { bucket?: Bucket; size?: number }) {
  if (bucket?.icon && bucket.icon !== "wallet") return <BucketIcon name={bucket.icon} size={size} />;
  return <ShoppingBag size={size} strokeWidth={2} aria-hidden />;
}

export const formatWeight = (value: number | null | undefined) => {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${value.toFixed(1)}kg`;
};

export const sortByOrder = <T extends { sortOrder: number }>(items: T[]) =>
  [...items].sort((a, b) => a.sortOrder - b.sortOrder);

export const formatDateTimeLabel = (iso: string | null | undefined) => {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const weekday = ["日", "一", "二", "三", "四", "五", "六"][date.getDay()];
  return `${date.getMonth() + 1}月${date.getDate()}日 周${weekday}`;
};

export const toLocalDateKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

export const addDays = (date: Date, amount: number) => {
  const next = new Date(date);
  next.setDate(next.getDate() + amount);
  return next;
};

export const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"];

export const relativeDayLabel = (key: string, today: string) => {
  if (key === today) return "今天";
  const diff =
    (new Date(`${key}T00:00:00`).getTime() - new Date(`${today}T00:00:00`).getTime()) / 86400000;
  if (diff === -1) return "昨天";
  if (diff === -2) return "前天";
  return "";
};

export const parseDateKey = (key: string) => {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month - 1, day);
};

export const toDateKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

export const formatShortDateTime = (iso: string | null | undefined) => {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

/** Downscale a picked photo to max 1200px wide JPEG (~150KB) and return a data URL. */
export const compressImageFile = async (file: File, maxWidth = 1200, quality = 0.82): Promise<string> => {
  const bitmapUrl = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image();
      element.onload = () => resolve(element);
      element.onerror = () => reject(new Error("图片读取失败"));
      element.src = bitmapUrl;
    });
    const scale = image.width > maxWidth ? maxWidth / image.width : 1;
    const width = Math.max(1, Math.round(image.width * scale));
    const height = Math.max(1, Math.round(image.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("浏览器不支持图片压缩");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    return canvas.toDataURL("image/jpeg", quality);
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
};
