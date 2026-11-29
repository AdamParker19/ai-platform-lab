export type InferenceRequest = { requestId: string; document: string };
export type InferenceResult = {
  prediction: "positive" | "negative";
  confidence: number;
  modelVersion: string;
};

export interface InferenceProvider {
  invoke(request: InferenceRequest, signal: AbortSignal): Promise<InferenceResult>;
}

export class InferenceError extends Error {
  constructor(readonly kind: "transient" | "timeout" | "invalid-response" | "upstream", message: string) {
    super(message);
  }
}

const transientStatuses = new Set([408, 429, 502, 503, 504]);
const transientNetworkCodes = new Set([
  "ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET",
]);

function validPrediction(value: unknown): value is InferenceResult {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (v.prediction === "positive" || v.prediction === "negative") &&
    typeof v.confidence === "number" && Number.isFinite(v.confidence) &&
    v.confidence >= 0 && v.confidence <= 1 &&
    typeof v.modelVersion === "string" && v.modelVersion.length > 0;
}

export class HttpInferenceProvider implements InferenceProvider {
  constructor(private readonly inferenceUrl: string) {}

  async invoke(request: InferenceRequest, signal: AbortSignal): Promise<InferenceResult> {
    try {
      const response = await fetch(new URL("/predict", this.inferenceUrl), {
        method: "POST",
        headers: { "content-type": "application/json", "x-request-id": request.requestId },
        body: JSON.stringify({ text: request.document }),
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        const kind = transientStatuses.has(response.status) ? "transient" : "upstream";
        throw new InferenceError(kind, "Inference service failed");
      }
      const value: unknown = await response.json();
      if (!validPrediction(value)) throw new InferenceError("invalid-response", "Invalid inference response");
      return value;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof SyntaxError) throw new InferenceError("invalid-response", "Invalid inference response");
      const cause = error instanceof TypeError ? error.cause as NodeJS.ErrnoException | undefined : undefined;
      if (cause?.code && transientNetworkCodes.has(cause.code)) {
        throw new InferenceError("transient", "Inference service unavailable");
      }
      throw error;
    }
  }
}
