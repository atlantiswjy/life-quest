#!/usr/bin/env python3
"""Add a product URL or text to the Life Quest wishlist."""

from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Any

from common import ROOT, load_env_file, request_json


def build_wish_payload(text_or_url: str, *, price: int | None = None, wish_type: str = "item") -> dict[str, Any]:
    payload: dict[str, Any] = {"textOrUrl": text_or_url, "wishType": wish_type}
    if price is not None:
        payload["price"] = price
    return payload


def post_wish(base_url: str, api_key: str, payload: dict[str, Any]) -> dict[str, Any]:
    response = request_json(
        "POST",
        base_url.rstrip("/") + "/api/verifier/wishes",
        payload,
        api_key=api_key,
    )
    return response if isinstance(response, dict) else {}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("textOrUrl", help="product URL or wish text")
    parser.add_argument("--price", type=int, help="price in CNY yuan")
    parser.add_argument("--type", choices=("item", "experience"), default="item", dest="wish_type")
    args = parser.parse_args()
    if args.price is not None and args.price < 0:
        parser.error("--price must be non-negative")
    load_env_file(ROOT / ".local" / "sync.env")
    base_url = os.environ.get("LIFE_QUEST_URL", "").strip()
    api_key = os.environ.get("VERIFIER_API_KEY", "").strip()
    if not base_url or not api_key:
        print("LIFE_QUEST_URL and VERIFIER_API_KEY are required", file=sys.stderr)
        return 2
    payload = build_wish_payload(args.textOrUrl, price=args.price, wish_type=args.wish_type)
    result = post_wish(base_url, api_key, payload)
    print(json.dumps({"ok": True, "wish": result.get("wish", result)}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
