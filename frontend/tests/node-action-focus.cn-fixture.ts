export function cn(...inputs: unknown[]) {
  return inputs.filter((value) => typeof value === "string" && value.length > 0).join(" ");
}
