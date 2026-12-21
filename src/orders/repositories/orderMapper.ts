import { OrderStatus, PaymentStatus } from '../../common/types';
import { centsToAmount } from '../../utils/money';

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total_cents: string;
  delivery_lat: number;
  delivery_lng: number;
  delivery_address: string | null;
  idempotency_key: string;
  request_hash: string;
  assigned_rider_id: string | null;
  notes: string | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface OrderDto {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  delivery_lat: number;
  delivery_lng: number;
  delivery_address: string | null;
  assigned_rider_id: string | null;
  notes: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

export function mapOrderRow(row: OrderRow): OrderDto {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    status: row.status,
    payment_status: row.payment_status,
    total: centsToAmount(row.total_cents),
    delivery_lat: row.delivery_lat,
    delivery_lng: row.delivery_lng,
    delivery_address: row.delivery_address,
    assigned_rider_id: row.assigned_rider_id,
    notes: row.notes,
    accepted_at: row.accepted_at ? new Date(row.accepted_at).toISOString() : null,
    ready_at: row.ready_at ? new Date(row.ready_at).toISOString() : null,
    picked_up_at: row.picked_up_at ? new Date(row.picked_up_at).toISOString() : null,
    delivered_at: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
    cancelled_at: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}
