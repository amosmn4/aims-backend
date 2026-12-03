import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

export const PAYMENT_SOURCES = {
  "water-paybill": {
    label: "M-Pesa paybill",
    urlKey: "PAYMENT_GATEWAY_URL",
    secretKey: "PAYMENT_GATEWAY_BRIDGE_KEY",
    actions: ["allocate", "retry"],
  },
  "amsol-pay": {
    label: "Amsol Pay cards",
    urlKey: "AMSOL_PAY_URL",
    secretKey: "AMSOL_PAY_BRIDGE_KEY",
    actions: ["retry", "release", "resolve", "refund"],
  },
} as const;

export type PaymentSource = keyof typeof PAYMENT_SOURCES;
export const PAYMENT_SOURCE_IDS = Object.keys(PAYMENT_SOURCES) as PaymentSource[];

export function paymentSource(value: unknown, fallback: PaymentSource = "water-paybill") {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "string" && value in PAYMENT_SOURCES) return value as PaymentSource;
  throw new BadRequestException("Unknown payment gateway.");
}

@Injectable()
export class PaymentGatewayService {
  constructor(private readonly config: ConfigService) {}

  isConfigured(source: PaymentSource = "water-paybill") {
    const settings = PAYMENT_SOURCES[source];
    return (
      !!this.config.get<string>(settings.urlKey) && !!this.config.get<string>(settings.secretKey)
    );
  }

  get configured() {
    return PAYMENT_SOURCE_IDS.some((source) => this.isConfigured(source));
  }

  async request<T>(
    path: string,
    method = "GET",
    body?: unknown,
    source: PaymentSource = "water-paybill",
  ): Promise<T> {
    const settings = PAYMENT_SOURCES[source];
    const base = this.config.get<string>(settings.urlKey);
    const key = this.config.get<string>(settings.secretKey);
    if (!base || !key)
      throw new ServiceUnavailableException(`The ${settings.label} gateway is not connected.`);
    const url = new URL(base);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      url.username ||
      url.password ||
      (url.protocol !== "https:" && !(local && this.config.get("NODE_ENV") !== "production"))
    ) {
      throw new ServiceUnavailableException(`The ${settings.label} gateway requires HTTPS.`);
    }
    let response: Response;
    try {
      response = await fetch(`${base.replace(/\/$/, "")}/aims/${path}`, {
        method,
        headers: {
          Authorization: `Aims-Key ${key}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
        redirect: "error",
      });
    } catch {
      throw new BadGatewayException(
        `The ${settings.label} gateway could not be reached. Please retry.`,
      );
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const details = Object.entries(data)
        .map(
          ([field, value]) =>
            `${field}: ${Array.isArray(value) ? value.join(", ") : String(value)}`,
        )
        .join("; ");
      throw new HttpException(
        { message: details || `The ${settings.label} gateway rejected the request.` },
        [400, 404, 409].includes(response.status) ? response.status : 502,
      );
    }
    const isJson = response.headers.get("content-type")?.includes("application/json");
    const data = isJson ? await response.json().catch(() => undefined) : undefined;
    if (data === undefined)
      throw new BadGatewayException(
        `The ${settings.label} gateway returned an unexpected reply. Check its address.`,
      );
    return data as T;
  }
}
