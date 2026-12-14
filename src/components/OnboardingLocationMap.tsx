import React, { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import {
  DEFAULT_MAP_CENTER,
  MAP_PROVIDER_CONFIG,
  areValidCoordinates,
  roundCoordinate,
  type GeoCoordinates,
} from '../lib/geolocationTimezone';

interface OnboardingLocationMapProps {
  coordinates: GeoCoordinates | null;
  onChangeCoordinates: (coords: GeoCoordinates) => void;
  heightClassName?: string;
}

function createPinDivIcon(): L.DivIcon {
  return L.divIcon({
    className: 'jogo-onboarding-map-pin',
    iconSize: [36, 44],
    iconAnchor: [18, 42],
    html: `
      <div style="width:36px;height:44px;display:flex;align-items:center;justify-content:center;filter:drop-shadow(0 4px 8px rgba(0,0,0,0.28));cursor:grab;">
        <svg width="34" height="42" viewBox="0 0 34 42" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M17 1C8.71573 1 2 7.71573 2 16C2 26.8 14.95 39.4 16.22 40.6C16.66 41.02 17.34 41.02 17.78 40.6C19.05 39.4 32 26.8 32 16C32 7.71573 25.2843 1 17 1Z" fill="#129D44" stroke="#FFFFFF" stroke-width="2.5"/>
          <circle cx="17" cy="16" r="5.5" fill="#FFFFFF"/>
        </svg>
      </div>
    `,
  });
}

const OnboardingLocationMap: React.FC<OnboardingLocationMapProps> = ({
  coordinates,
  onChangeCoordinates,
  heightClassName = 'h-64 sm:h-72',
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const markerRef = useRef<L.Marker | null>(null);
  const onChangeRef = useRef(onChangeCoordinates);
  const [tileError, setTileError] = useState(false);

  onChangeRef.current = onChangeCoordinates;

  useEffect(() => {
    const container = containerRef.current;
    if (!container || mapRef.current) return;

    const initialCenter = areValidCoordinates(coordinates) ? coordinates : DEFAULT_MAP_CENTER;
    const initialZoom = areValidCoordinates(coordinates) ? 16 : 12;

    const map = L.map(container, {
      center: [initialCenter.lat, initialCenter.lng],
      zoom: initialZoom,
      zoomControl: true,
      scrollWheelZoom: true,
    });

    const tileLayer = L.tileLayer(MAP_PROVIDER_CONFIG.tileUrl, {
      attribution: MAP_PROVIDER_CONFIG.tileAttribution,
      maxZoom: 19,
    });

    tileLayer.on('tileerror', () => {
      setTileError(true);
    });
    tileLayer.on('tileload', () => {
      setTileError(false);
    });

    tileLayer.addTo(map);

    const marker = L.marker([initialCenter.lat, initialCenter.lng], {
      draggable: true,
      icon: createPinDivIcon(),
    }).addTo(map);

    marker.on('dragend', () => {
      const pos = marker.getLatLng();
      onChangeRef.current({
        lat: roundCoordinate(pos.lat),
        lng: roundCoordinate(pos.lng),
      });
    });

    map.on('click', (event: L.LeafletMouseEvent) => {
      const next = {
        lat: roundCoordinate(event.latlng.lat),
        lng: roundCoordinate(event.latlng.lng),
      };
      marker.setLatLng([next.lat, next.lng]);
      onChangeRef.current(next);
    });

    mapRef.current = map;
    markerRef.current = marker;

    const resizeTimer = window.setTimeout(() => {
      map.invalidateSize();
    }, 120);

    return () => {
      window.clearTimeout(resizeTimer);
      map.remove();
      mapRef.current = null;
      markerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const marker = markerRef.current;
    if (!map || !marker || !areValidCoordinates(coordinates)) return;

    const currentLatLng = marker.getLatLng();
    const sameSpot =
      Math.abs(currentLatLng.lat - coordinates.lat) < 0.00001 &&
      Math.abs(currentLatLng.lng - coordinates.lng) < 0.00001;

    if (!sameSpot) {
      marker.setLatLng([coordinates.lat, coordinates.lng]);
      const targetZoom = Math.max(map.getZoom(), 16);
      map.setView([coordinates.lat, coordinates.lng], targetZoom, { animate: true });
    }
  }, [coordinates]);

  return (
    <div className="relative w-full">
      <div
        ref={containerRef}
        className={`w-full ${heightClassName} rounded-2xl overflow-hidden border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 z-0`}
      />
      {tileError && (
        <div className="mt-2 px-3 py-2 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs">
          El mapa tardó en cargar algunas cuadrículas, pero igual podés mover el pin o ingresar la dirección manualmente.
        </div>
      )}
    </div>
  );
};

export default OnboardingLocationMap;
