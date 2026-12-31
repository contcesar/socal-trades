import type { County } from "./types";

// The counties we cover. County name strings on a business
// must match one of these exactly.
export const COUNTIES: County[] = [
  { name: "Los Angeles", slug: "los-angeles" },
  { name: "Orange", slug: "orange" },
  { name: "San Diego", slug: "san-diego" },
  { name: "Riverside", slug: "riverside" },
  { name: "San Bernardino", slug: "san-bernardino" },
  { name: "Ventura", slug: "ventura" },
  { name: "Santa Barbara", slug: "santa-barbara" },
  { name: "Imperial", slug: "imperial" },
  { name: "Kern", slug: "kern" },
  { name: "San Luis Obispo", slug: "san-luis-obispo" },
  { name: "Monterey", slug: "monterey" },
  { name: "Fresno", slug: "fresno" },
  { name: "Kings", slug: "kings" },
  { name: "Inyo", slug: "inyo" },
];
