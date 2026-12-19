import { AirportError } from "./errors.ts";
import { type HttpClient } from "./http.ts";
import type { components } from "./schema.d.ts";

export type PlaceSettings = components["schemas"]["PlaceSettings"];
export type PutPlaceSettingsRequest = components["schemas"]["PutPlaceSettingsRequest"];
export type PlaceSettingsListResponse = components["schemas"]["PlaceSettingsListResponse"];
export type ResolvePlaceSettingsResponse = components["schemas"]["ResolvePlaceSettingsResponse"];

export interface PlacesClient {
	list(): Promise<PlaceSettings[]>;
	resolve(folder: string): Promise<PlaceSettings | null>;
	set(req: PutPlaceSettingsRequest): Promise<PlaceSettings>;
	remove(folder: string): Promise<void>;
}

export function createPlacesClient(http: HttpClient): PlacesClient {
	return {
		async list() {
			const res = await http.request<PlaceSettingsListResponse>({
				method: "GET",
				path: "/api/v1/places",
				errorClass: AirportError,
			});
			return res.places;
		},

		async resolve(folder) {
			const res = await http.request<ResolvePlaceSettingsResponse>({
				method: "GET",
				path: "/api/v1/places/resolve",
				query: { folder },
				errorClass: AirportError,
			});
			return res.place ?? null;
		},

		async set(req) {
			return http.request<PlaceSettings>({
				method: "PUT",
				path: "/api/v1/places",
				body: req,
				errorClass: AirportError,
			});
		},

		async remove(folder) {
			await http.request<void>({
				method: "DELETE",
				path: "/api/v1/places",
				query: { folder },
				errorClass: AirportError,
			});
		},
	};
}
