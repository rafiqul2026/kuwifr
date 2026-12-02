// server/src/models/RepurchaseProduct.js
const mongoose = require('mongoose');

/**
 * Repurchase Store catalog — previously a hardcoded array inside
 * repurchase.controller.js (REPURCHASE_PRODUCTS) with no way to attach real
 * product photos. Now a real collection so admin can manage products and
 * upload up to 4 original photos per product from the Admin Panel, the same
 * way an e-commerce platform would.
 *
 * `id` is the stable, human-readable slug (e.g. 'kfr-p01') that
 * RepurchasePurchase.items[].productId, cart state on the client, and
 * priceCart() in repurchase.controller.js all key off — kept distinct from
 * Mongo's own `_id` so existing purchase history / cart references never
 * break even though the catalog is now DB-backed.
 */
const repurchaseProductSchema = new mongoose.Schema(
  {
    id: {
      type: String,
      required: true,
      unique: true,
      trim: true
    },
    name: {
      type: String,
      required: true,
      trim: true
    },
    category: {
      type: String,
      required: true,
      trim: true
    },
    // Optional — shown on the public storefront's product cards/detail page
    // and used for the meta description / Product JSON-LD there. Existing
    // products created before this field existed simply have an empty one.
    description: {
      type: String,
      trim: true,
      default: ''
    },
    // Optional marketing badge (e.g. "Best Seller", "Popular", "Value Pack")
    // shown on the storefront product card. Purely cosmetic — no business
    // logic reads this.
    tag: {
      type: String,
      trim: true,
      default: ''
    },
    mrp: {
      type: Number,
      required: true
    },
    ksp: {
      type: Number,
      required: true
    },
    kbp: {
      type: Number,
      required: true
    },
    // Optional net weight / volume shown on the storefront (e.g. 500 g, 1 L).
    // `null` = not set — existing products are unaffected.
    weight: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isFinite(v) && v > 0 && v <= 100000),
        message: 'Weight must be greater than 0 and at most 100,000'
      }
    },
    weightUnit: {
      type: String,
      enum: ['g', 'kg', 'ml', 'l'],
      default: 'g'
    },
    // Optional pack quantity — how many units one purchase contains
    // (e.g. 3 pcs, 60 tablets, 2 bottles). Informational: the product still
    // has one MRP / KSP / KBP for the whole pack. `null` = not set.
    packQuantity: {
      type: Number,
      default: null,
      validate: {
        validator: (v) => v === null || (Number.isInteger(v) && v >= 1 && v <= 10000),
        message: 'Pack quantity must be a whole number from 1 to 10,000'
      }
    },
    packUnit: {
      type: String,
      enum: ['pcs', 'pack', 'bottle', 'jar', 'box', 'packet', 'sachet', 'tablet', 'capsule', 'strip', 'tube', 'can'],
      default: 'pcs'
    },
    // Up to 4 original product photos, admin-uploaded via Cloudinary — see
    // repurchase.controller.js's createRepurchaseProduct/updateRepurchaseProduct.
    images: [
      {
        url: { type: String, required: true },
        publicId: { type: String, required: true }
      }
    ],
    // Units in stock, managed from Admin > Products. `null` = stock not
    // tracked (unlimited) — the default, so existing products behave
    // exactly as before until an admin turns tracking on. Deducted when an
    // admin approves a repurchase or package order (see utils/stock.js).
    stock: {
      type: Number,
      default: null,
      min: [0, 'Stock cannot be negative'],
      validate: {
        validator: (v) => v === null || Number.isInteger(v),
        message: 'Stock must be a whole number'
      }
    },
    // "Low stock" warning threshold shown to admins.
    lowStockThreshold: {
      type: Number,
      default: 5,
      min: 0
    },
    isActive: {
      type: Boolean,
      default: true
    },
    // Controls display order on the member-facing Repurchase Store grid.
    sortOrder: {
      type: Number,
      default: 0
    }
  },
  { timestamps: true }
);

module.exports = mongoose.model('RepurchaseProduct', repurchaseProductSchema);
