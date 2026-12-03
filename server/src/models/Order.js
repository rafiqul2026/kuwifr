const mongoose = require('mongoose');

/**
 * Order Schema - Tracks all member orders
 */
const OrderSchema = new mongoose.Schema({
  // Order Identification
  orderNumber: {
    type: String,
    required: true,
    unique: true
  },
  userId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },

  // Package Information
  // NOT required — a Repurchase Store order (orderType: 'REPURCHASE') has no
  // backing Package document at all, only a cart of REPURCHASE_PRODUCTS
  // catalog items (see repurchase.controller.js). Package-activation orders
  // still always set this.
  packageId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Package'
  },
  packageName: {
    type: String,
    required: true
  },
  packageType: {
    type: String,
    required: true
  },
  // Was previously undeclared, so every controller's `orderType: 'PACKAGE'`
  // / `orderType: 'REPURCHASE'` write was silently dropped by Mongoose
  // strict mode — orders saved fine but this field was never actually
  // persisted. That broke the admin Package Sales Report, whose search
  // used a hard `{ orderType: 'PACKAGE' }` filter that matched zero
  // documents. No enum here (unlike paymentType) because createOrder
  // passes this straight through from req.body, and a strict enum would
  // turn any unexpected client value into an order-creation failure.
  orderType: {
    type: String,
    default: 'REPURCHASE'
  },

  // Products in Order — denormalized (name/sku/price/kbp written directly by
  // every order-creation path); productId has no `ref` since it was never
  // actually populated against a Product document anywhere in the codebase.
  products: [{
    productId: {
      type: mongoose.Schema.Types.ObjectId
    },
    name: {
      type: String,
      required: true
    },
    sku: String,
    quantity: {
      type: Number,
      required: true,
      min: 1,
      default: 1
    },
    price: {
      type: Number,
      required: true
    },
    kbp: {
      type: Number,
      required: true
    }
  }],

  // Pricing
  subtotal: {
    type: Number,
    required: true
  },
  tax: {
    type: Number,
    default: 0
  },
  deliveryCharge: {
    type: Number,
    default: 0
  },
  totalAmount: {
    type: Number,
    required: true
  },

  // KBP Generated
  kbpGenerated: {
    type: Number,
    default: 0
  },
  kbpBreakdown: {
    type: Map,
    of: Number
  },
  // Repurchase Store orders only: the Self Repurchase Cashback (admin-
  // configurable %, business default 20%) actually credited to the buyer's
  // Repurchase Wallet for this order — stored here (rather than recomputed
  // client-side against a possibly-stale hardcoded rate) so the Orders page
  // and invoice always show the real, already-credited amount.
  selfCashback: {
    type: Number,
    default: 0
  },

  // Payment Information
  // 'ONLINE_GATEWAY' added — every controller that creates an Order
  // (order.controller.js's createOrder/activateCashPackage,
  // packagePurchase.controller.js's approvePackagePurchase) writes this
  // value, not the original 'ONLINE'/'OFFLINE', so Order.create() was
  // throwing a required-enum ValidationError on every order in the app.
  paymentType: {
    type: String,
    enum: ['ONLINE', 'OFFLINE', 'ONLINE_GATEWAY'],
    required: true
  },
  // Was previously undeclared, so every controller's `paymentMethod: 'CASH'
  // / 'UPI_GATEWAY' / 'ADMIN_MANUAL'` write was silently dropped by
  // Mongoose strict mode — the order saved fine but the payment method was
  // never actually recorded.
  // Purchase receipt email to the member (transactionalEmail.service.js).
  // sentAt is claimed atomically before sending so a receipt goes out once.
  receiptEmail: {
    sentAt: { type: Date, default: null },
    status: { type: String, enum: ['SENDING', 'SENT', 'LOGGED_ONLY', 'FAILED'], default: undefined },
    error: { type: String, default: '' }
  },
  paymentMethod: {
    type: String,
    default: 'ONLINE_GATEWAY'
  },
  courierPartner: {
    type: String
  },

  // Online Payment (Razorpay)
  razorpayOrderId: {
    type: String
  },
  razorpayPaymentId: {
    type: String
  },
  razorpaySignature: {
    type: String
  },

  // Offline Payment (UPI/QR)
  offlinePayment: {
    upiId: String,
    qrCodeUrl: String,
    screenshot: {
      url: String,
      publicId: String,
      uploadedAt: Date
    },
    transactionId: String,
    paymentDate: Date,
    remarks: String
  },

  // Payment Status
  // NOTE: 'COMPLETED' and 'SUCCESS' are included alongside the original
  // PAYMENT_COMPLETED/VERIFIED vocabulary because every order-creation code
  // path in this codebase (order.controller.js createOrder/activateCashPackage,
  // admin.controller.js activateMemberWithPackage) writes 'COMPLETED' or
  // 'SUCCESS' directly. Without these, Order.create()/order.save() throws a
  // Mongoose ValidationError on every single order — i.e. every package
  // purchase and cash activation in the app was failing at the DB layer.
  paymentStatus: {
    type: String,
    enum: [
      'PENDING',
      'PAYMENT_INITIATED',
      'PAYMENT_COMPLETED',
      'PAYMENT_FAILED',
      'AWAITING_VERIFICATION',
      'VERIFICATION_PENDING',
      'VERIFIED',
      'REJECTED',
      'REFUNDED',
      'COMPLETED',
      'SUCCESS'
    ],
    default: 'PENDING'
  },

  // Verification (for offline payments)
  verification: {
    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    },
    verifiedAt: Date,
    verificationRemarks: String,
    rejectionReason: String,
    verificationAttempts: {
      type: Number,
      default: 0
    }
  },

  // Order Status
  // 'COMPLETED' added alongside 'DELIVERED' for the same reason as
  // paymentStatus above — admin.controller.js and product.service.js write
  // orderStatus: 'COMPLETED' directly and would otherwise fail validation.
  orderStatus: {
    type: String,
    enum: [
      'PENDING',
      'PAID',
      'PROCESSING',
      'SHIPPED',
      'DELIVERED',
      'CANCELLED',
      'REFUNDED',
      'PROCESSING_FAILED',
      'COMPLETED'
    ],
    default: 'PENDING'
  },

  // Delivery Information
  deliveryAddress: {
    fullName: String,
    addressLine1: String,
    addressLine2: String,
    city: String,
    state: String,
    pincode: String,
    phoneNumber: String,
    landmark: String
  },

  // Tracking
  trackingNumber: String,
  shippingDate: Date,
  deliveredDate: Date,

  // Status History
  statusHistory: [{
    status: String,
    timestamp: {
      type: Date,
      default: Date.now
    },
    note: String,
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    }
  }],

  // Timestamps
  createdAt: {
    type: Date,
    default: Date.now
  },
  updatedAt: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true
});

// Generate Order Number before saving
OrderSchema.pre('save', function(next) {
  if (!this.orderNumber) {
    const date = new Date();
    const year = date.getFullYear().toString().slice(-2);
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const random = Math.floor(Math.random() * 10000).toString().padStart(4, '0');
    this.orderNumber = `ORD${year}${month}${day}${random}`;
  }
  next();
});

// Compound Indexes for fast queries
OrderSchema.index({ userId: 1, createdAt: -1 });
OrderSchema.index({ paymentStatus: 1, orderStatus: 1 });
OrderSchema.index({ 'offlinePayment.transactionId': 1 }, { sparse: true });

module.exports = mongoose.models.Order || mongoose.model('Order', OrderSchema);