"use client";
import { useState } from "react";
import { configuredVariants } from "../rulesets/preview";
import { formatVariantId } from "../../ids";
import { Choice, Text } from "./form-fields";
import type { Json } from "./promo-builder";

export function ProductField({
  profile,
  value,
  onChange,
  productLabel = "Product",
  recommended = false,
  featured = false,
  optional = false,
}: {
  profile: Json;
  value: string;
  onChange: (value: string) => void;
  productLabel?: string;
  recommended?: boolean;
  featured?: boolean;
  optional?: boolean;
}) {
  const [manual, setManual] = useState(false);
  const ids = configuredVariants([
    profile["blocks"],
    profile["rulesets"],
    profile["landingPages"],
  ]).filter((id) => !id.includes(",") && id !== ":manual:");
  const custom = manual || (!!value && !ids.includes(value));
  const label = recommended
    ? "Recommended products"
    : featured
      ? "Featured products (optional, up to 3)"
      : optional
        ? "Product (optional)"
        : productLabel;
  return (
    <>
      <Choice
        label={label}
        value={custom ? ":manual:" : value}
        options={[
          ["", featured || optional ? "None" : "Choose a product"],
          ...ids.map((id) => [id, formatVariantId(id)] as const),
          [":manual:", featured || recommended ? "Enter variant IDs" : "Enter variant ID"],
        ]}
        onChange={(id) => {
          setManual(id === ":manual:");
          if (id !== ":manual:") onChange(id);
        }}
      />
      {custom && (
        <Text
          label={recommended ? "Recommended variant IDs" : featured ? "Variant IDs" : "Variant ID"}
          placeholder={
            recommended
              ? "Separate with commas"
              : featured
                ? "Up to 3, separated by commas"
                : "Variant ID"
          }
          value={value}
          onChange={onChange}
        />
      )}
    </>
  );
}
