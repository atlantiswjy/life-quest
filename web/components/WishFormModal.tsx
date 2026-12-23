import { Link2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { BootstrapResponse, Bucket, WishItem, WishType } from "../../shared/types";
import { api, rest } from "../api";
import { useApp } from "../store";
import { parseAmount, parsePositiveInt, sortByOrder, yuan } from "../utils";
import { Field, SegmentPicker, TextInput } from "./Field";
import { Modal } from "./Modal";

const defaultCoolingHours = (price: number) => (price >= 500 ? 168 : 72);

export function WishFormModal({ wish, onClose }: { wish?: WishItem; onClose: () => void }) {
  const { data, setBootstrap, toast, notifyError } = useApp();
  const buckets = sortByOrder(data.buckets).filter((bucket) => !bucket.archived);
  const [title, setTitle] = useState(wish?.title ?? "");
  const [price, setPrice] = useState(wish ? String(wish.price) : "");
  const [bucketId, setBucketId] = useState(wish?.bucketId ?? buckets[0]?.id ?? "general");
  const [shardsRequired, setShardsRequired] = useState(String(wish?.shardsRequired ?? 0));
  const [coolingHours, setCoolingHours] = useState(String(wish?.coolingHours ?? 72));
  const [imageUrl, setImageUrl] = useState(wish?.imageUrl ?? "");
  const [productUrl, setProductUrl] = useState(wish?.productUrl ?? "");
  const [note, setNote] = useState(wish?.note ?? "");
  const [wishType, setWishType] = useState<WishType>(wish?.wishType ?? "item");
  const [linkInput, setLinkInput] = useState("");
  const [parsing, setParsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = Boolean(wish) && data.verifierEnabled && wish?.status === "pending";

  const parsedPrice = parseAmount(price);

  const parseLink = async () => {
    const text = linkInput.trim();
    if (!text || parsing) return;
    setParsing(true);
    setError(null);
    try {
      const result = await rest.parseWishLink(text);
      if (result.title) setTitle(result.title);
      if (typeof result.price === "number" && Number.isFinite(result.price)) {
        const parsed = Math.round(result.price);
        // A pending wish under referee mode must never get cheaper by re-parsing a link.
        if (!locked || !wish || parsed >= wish.price) setPrice(String(parsed));
        if (!wish) setCoolingHours(String(defaultCoolingHours(Math.round(result.price))));
      }
      if (result.imageUrl) setImageUrl(result.imageUrl);
      if (result.productUrl) setProductUrl(result.productUrl);
      toast({ kind: "info", title: "已自动填充商品信息" });
    } catch (err) {
      notifyError(err, "链接解析失败，可手动填写");
    } finally {
      setParsing(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const priceValue = parseAmount(price);
    const shards = parsePositiveInt(shardsRequired);
    const hours = parsePositiveInt(coolingHours);
    if (!title.trim()) return setError("请填写想买的东西");
    if (priceValue === null || priceValue < 0) return setError("请输入有效的价格");
    if (shards === null) return setError("碎片数需为非负整数");
    if (hours === null) return setError("冷静期需为非负整数（小时）");
    if (locked && wish) {
      if (priceValue < wish.price) return setError("冷静期内不能调低价格，如填错请让我帮你改");
      if (shards < wish.shardsRequired) return setError("冷静期内不能调低所需碎片，如填错请让我帮你改");
      if (hours < wish.coolingHours) return setError("冷静期内不能缩短冷静期，如填错请让我帮你改");
    }
    setBusy(true);
    setError(null);
    try {
      const body = {
        title: title.trim(),
        wishType,
        price: priceValue,
        bucketId,
        shardsRequired: shards,
        coolingHours: hours,
        imageUrl: imageUrl.trim(),
        productUrl: productUrl.trim(),
        note: note.trim(),
      };
      const result = wish
        ? await api.patch<{ wish: WishItem; bootstrap: BootstrapResponse }>(`/api/wishes/${wish.id}`, body)
        : await api.post<{ wish: WishItem; bootstrap: BootstrapResponse }>("/api/wishes", body);
      setBootstrap(result.bootstrap);
      toast({
        kind: "info",
        title: wish ? "心愿已更新" : "已加入心愿单",
        detail: wish ? undefined : `冷静期 ${hours >= 24 ? `${Math.round(hours / 24)} 天` : `${hours} 小时`}`,
      });
      onClose();
    } catch (err) {
      notifyError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={wish ? "编辑心愿" : "记一个想买的东西"} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div className="flex items-center gap-2">
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-stone-100 text-stone-500 dark:bg-slate-700/70 dark:text-slate-300">
            <Link2 size={16} aria-hidden />
          </span>
          <input
            value={linkInput}
            onChange={(event) => setLinkInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void parseLink();
              }
            }}
            placeholder="粘贴商品链接自动填充"
            aria-label="粘贴商品链接自动填充"
            className="input min-w-0 flex-1 py-2 text-sm"
          />
          <button
            type="button"
            onClick={() => void parseLink()}
            disabled={parsing || !linkInput.trim()}
            className="btn-soft h-9 min-h-9 shrink-0 px-3 text-xs"
          >
            {parsing ? "解析中…" : "解析"}
          </button>
        </div>
        <Field label="心愿类型">
          <SegmentPicker
            value={wishType}
            onChange={setWishType}
            options={[
              { value: "item", label: "实物商品" },
              { value: "experience", label: "体验/休假" },
            ]}
          />
        </Field>
        <Field label="想买什么">
          <TextInput
            autoFocus
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="例如：无线降噪耳机"
            maxLength={80}
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="价格（¥）">
            <TextInput
              type="number"
              inputMode="numeric"
              min={locked && wish ? wish.price : 0}
              step={1}
              value={price}
              onChange={(event) => {
                setPrice(event.target.value);
                if (!wish) setCoolingHours(String(defaultCoolingHours(parseAmount(event.target.value) ?? 0)));
              }}
              placeholder="例如 1299"
            />
          </Field>
          <Field label="所需碎片（◆）">
            <TextInput
              type="number"
              inputMode="numeric"
              min={locked && wish ? wish.shardsRequired : 0}
              step={1}
              value={shardsRequired}
              onChange={(event) => setShardsRequired(event.target.value)}
            />
          </Field>
        </div>
        {locked && (
          <p className="rounded-xl bg-stone-100/80 px-3 py-2 text-xs leading-relaxed text-stone-500 dark:bg-slate-800/60 dark:text-slate-400">
            冷静期内不能调低价格或缩短冷静期，如填错请让我帮你改
          </p>
        )}
        <Field label="使用额度池">
          <select value={bucketId} onChange={(event) => setBucketId(event.target.value)} className="input">
            {buckets.map((bucket: Bucket) => (
              <option key={bucket.id} value={bucket.id}>
                {bucket.name} · {yuan(bucket.balance)}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label="冷静期（小时）"
          hint={
            locked
              ? "冷静期内不能缩短原冷静期"
              : wish
              ? "为防止绕过冷静期，无法缩短原冷静期"
              : `默认 ${defaultCoolingHours(parsedPrice ?? 0)} 小时（满 ¥500 为 168 小时）`
          }
        >
          <TextInput
            type="number"
            inputMode="numeric"
            min={locked && wish ? wish.coolingHours : 0}
            step={1}
            value={coolingHours}
            onChange={(event) => setCoolingHours(event.target.value)}
          />
        </Field>
        <Field label="图片链接（可选）">
          <TextInput
            type="url"
            inputMode="url"
            value={imageUrl}
            onChange={(event) => setImageUrl(event.target.value)}
            placeholder="https://"
          />
        </Field>
        <Field label="商品链接（可选）">
          <TextInput
            type="url"
            inputMode="url"
            value={productUrl}
            onChange={(event) => setProductUrl(event.target.value)}
            placeholder="https://"
          />
        </Field>
        <Field label="备注（可选）">
          <textarea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="为什么想要它？"
            rows={2}
            className="input resize-none"
            maxLength={200}
          />
        </Field>
        {error && (
          <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm font-medium text-rose-600 dark:bg-rose-500/15 dark:text-rose-300">
            {error}
          </p>
        )}
        <button type="submit" className="btn-primary w-full" disabled={busy}>
          {busy ? "保存中…" : wish ? "保存修改" : "放进心愿单"}
        </button>
      </form>
    </Modal>
  );
}
