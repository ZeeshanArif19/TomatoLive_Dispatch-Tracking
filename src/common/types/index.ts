export type UserRole = 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'CANCELLED';

export type ReservationStatus = 'OFFERED' | 'ACCEPTED' | 'RELEASED' | 'EXPIRED';

export type DelayCategory =
  | 'RESTAURANT_PREPARATION_DELAY'
  | 'RIDER_UNAVAILABLE'
  | 'RIDER_ASSIGNMENT_DELAY'
  | 'DELIVERY_DELAY'
  | 'CUSTOMER_RELATED_DELAY'
  | 'UNKNOWN';

export interface AuthUser {
  userId: string;
  role: UserRole;
  email: string;
  customerId?: string;
  restaurantId?: string;
  riderId?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      rawBody?: Buffer;
    }
  }
}
