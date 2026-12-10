/**
 * Untyped helper for the legacy write routes (user upsert, ride create,
 * Stripe intent). Reads go through `@/lib/api`. These calls move to the typed
 * client when their gateway endpoints exist (Faz 3/4).
 */
export const fetchAPI = async (url: string, options?: RequestInit) => {
  try {
    const response = await fetch(url, options);
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    return await response.json();
  } catch (error) {
    console.error("Fetch error:", error);
    throw error;
  }
};
