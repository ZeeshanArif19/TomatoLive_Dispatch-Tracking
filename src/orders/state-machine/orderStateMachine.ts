import { OrderStatus, UserRole } from '../../common/types';
import { Errors } from '../../common/errors/AppError';

interface TransitionRule {
  from: OrderStatus[];
  roles: UserRole[];
  requiresPaymentSucceeded?: boolean;
}

export const ORDER_TRANSITIONS: Record<OrderStatus, TransitionRule> = {
  PLACED: {
    from: [],
    roles: ['CUSTOMER'],
  },
  ACCEPTED: {
    from: ['PLACED'],
    roles: ['RESTAURANT', 'ADMIN'],
    requiresPaymentSucceeded: true,
  },
  READY: {
    from: ['ACCEPTED'],
    roles: ['RESTAURANT', 'ADMIN'],
  },
  PICKED_UP: {
    from: ['READY'],
    roles: ['RIDER', 'ADMIN'],
  },
  DELIVERED: {
    from: ['PICKED_UP'],
    roles: ['RIDER', 'ADMIN'],
  },
  CANCELLED: {
    from: ['PLACED', 'ACCEPTED', 'READY'],
    roles: ['CUSTOMER', 'RESTAURANT', 'ADMIN'],
  },
};

export interface ValidateTransitionParams {
  from: OrderStatus;
  to: OrderStatus;
  role: UserRole;
  paymentStatus: string;
}

export function validateOrderTransition(params: ValidateTransitionParams): void {
  const { from, to, role, paymentStatus } = params;
  const rule = ORDER_TRANSITIONS[to];

  if (!rule || !rule.from.includes(from)) {
    throw Errors.conflict(
      `Illegal order status transition from ${from} to ${to}`,
      'INVALID_ORDER_TRANSITION',
      { from, to }
    );
  }

  if (!rule.roles.includes(role)) {
    throw Errors.forbidden(
      `Role ${role} cannot transition an order from ${from} to ${to}`,
      'ROLE_TRANSITION_FORBIDDEN',
      { from, to, role }
    );
  }

  // Customers may only cancel before restaurant acceptance
  if (to === 'CANCELLED' && role === 'CUSTOMER' && from !== 'PLACED') {
    throw Errors.conflict(
      'Customers can only cancel an order before it is accepted by the restaurant',
      'CANCELLATION_NOT_ALLOWED',
      { from, to, role }
    );
  }

  if (rule.requiresPaymentSucceeded && paymentStatus !== 'SUCCEEDED') {
    throw Errors.conflict(
      'Order cannot be accepted until payment has succeeded',
      'PAYMENT_REQUIRED',
      { paymentStatus }
    );
  }
}
