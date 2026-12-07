// client/src/components/member/MobileCart.jsx
//
// Phone / small-tablet cart for the member stores (Product Store and
// Repurchase Store). On those screens the Order Summary column would land
// below the whole product list, so instead:
//   - a cart bar stays fixed above the bottom menu while the cart has items;
//   - tapping it opens the order summary as a bottom sheet: items with
//     quantity controls, price details, and Place Order.
// Hidden by CSS above 992px, where the Order Summary column is shown.
// Rendered into <body> so no page container can clip or re-anchor it.
import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { FiShoppingCart, FiChevronRight, FiX, FiTrash2 } from 'react-icons/fi';
import { cdnImage } from '../../utils/imageUrl';
import { formatProductSize } from '../../utils/productWeight';
import styles from './MobileCart.module.css';

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const num = (n) => Number(n || 0).toLocaleString('en-IN');

/**
 * @param {{product: object, qty: number}[]} items
 * @param {{itemCount, totalKSP, totalKBP, selfIncome}} totals
 */
const MobileCart = ({ items, totals, isActiveMember, selfRatePercent, open, onOpen, onClose, onQuantityChange, onPlaceOrder, busy }) => {
  const closeRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const isEmpty = items.length === 0;
  const sheetOpen = open && !isEmpty;

  // Removing the last item closes the sheet.
  useEffect(() => {
    if (open && isEmpty) onCloseRef.current();
  }, [open, isEmpty]);

  useEffect(() => {
    if (!sheetOpen) return undefined;
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();

    const onKey = (e) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    // The sheet is hidden on wide screens — don't leave the page locked
    // when a tablet is rotated.
    const wide = window.matchMedia('(min-width: 993px)');
    const onWide = (e) => {
      if (e.matches) onCloseRef.current();
    };
    document.addEventListener('keydown', onKey);
    wide.addEventListener?.('change', onWide);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', onKey);
      wide.removeEventListener?.('change', onWide);
      if (previousFocus?.isConnected) previousFocus.focus?.();
    };
  }, [sheetOpen]);

  if (isEmpty) return null;

  const itemWord = `${totals.itemCount} item${totals.itemCount === 1 ? '' : 's'}`;
  const totalMRP = items.reduce((sum, { product, qty }) => sum + Math.max(Number(product.mrp) || 0, product.ksp) * qty, 0);
  const saved = totalMRP - totals.totalKSP;

  return createPortal(
    <div className={styles.root}>
      {!sheetOpen && (
        <button type="button" className={styles.bar} onClick={onOpen} aria-label={`View cart, ${itemWord}, ${inr(totals.totalKSP)}`}>
          <span className={styles.barIcon} aria-hidden="true">
            <FiShoppingCart />
            <span className={styles.barCount}>{totals.itemCount}</span>
          </span>
          <span className={styles.barText}>
            <strong>{inr(totals.totalKSP)}</strong>
            <small>{itemWord} · +{num(totals.totalKBP)} KBP</small>
          </span>
          <span className={styles.barCta}>View Cart <FiChevronRight aria-hidden="true" /></span>
        </button>
      )}

      {sheetOpen && (
        <div className={styles.overlay} onClick={onClose}>
          <div className={styles.sheet} role="dialog" aria-modal="true" aria-labelledby="mobile-cart-title" onClick={(e) => e.stopPropagation()}>
            <div className={styles.head}>
              <h3 id="mobile-cart-title">Order Summary <span>({itemWord})</span></h3>
              <button ref={closeRef} type="button" className={styles.close} onClick={onClose} aria-label="Close cart"><FiX /></button>
            </div>

            <div className={styles.body}>
              <ul className={styles.items}>
                {items.map(({ product, qty }) => {
                  const size = formatProductSize(product);
                  const hasMrp = Number(product.mrp) > product.ksp;
                  return (
                    <li key={product.id} className={styles.item}>
                      <div className={styles.thumb}>
                        {product.images?.[0]?.url ? <img src={cdnImage(product.images[0].url, 160)} alt="" /> : <span aria-hidden="true">🛍️</span>}
                      </div>
                      <div className={styles.info}>
                        <p className={styles.name}>{product.name}</p>
                        {size && <span className={styles.meta}>{size}</span>}
                        <p className={styles.price}>
                          <strong>{inr(product.ksp * qty)}</strong>
                          {hasMrp && <s>{inr(product.mrp * qty)}</s>}
                          <span className={styles.kbp}>{num(product.kbp * qty)} KBP</span>
                        </p>
                        <div className={styles.controls}>
                          <div className={styles.stepper}>
                            <button type="button" onClick={() => onQuantityChange(product.id, -1)} aria-label={`Decrease quantity of ${product.name}`}>−</button>
                            <span aria-live="polite">{qty}</span>
                            <button
                              type="button"
                              onClick={() => onQuantityChange(product.id, 1)}
                              disabled={typeof product.stock === 'number' && qty >= product.stock}
                              aria-label={`Increase quantity of ${product.name}`}
                            >
                              +
                            </button>
                          </div>
                          <button type="button" className={styles.remove} onClick={() => onQuantityChange(product.id, -qty)} aria-label={`Remove ${product.name}`}>
                            <FiTrash2 aria-hidden="true" /> Remove
                          </button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>

              <div className={styles.details}>
                <h4>Price Details</h4>
                <div className={styles.row}><span>MRP ({itemWord})</span><span>{inr(totalMRP)}</span></div>
                {saved > 0 && <div className={styles.row}><span>Discount</span><span className={styles.green}>− {inr(saved)}</span></div>}
                <div className={`${styles.row} ${styles.total}`}><span>Total Amount</span><span>{inr(totals.totalKSP)}</span></div>
                <div className={styles.row}><span>KBP you collect</span><span className={styles.teal}>+ {num(totals.totalKBP)} KBP</span></div>
                {isActiveMember && (
                  <div className={styles.row}><span>Self Cashback ({selfRatePercent}%)</span><span className={styles.green}>+ {inr(totals.selfIncome)}</span></div>
                )}
                <p className={styles.note}>
                  {isActiveMember
                    ? 'KBP and cashback are added once admin verifies your payment.'
                    : 'KBP is added once admin verifies your payment. Cashback and income start after your membership is active.'}
                </p>
              </div>
            </div>

            <div className={styles.foot}>
              <div className={styles.footTotal}>
                <strong>{inr(totals.totalKSP)}</strong>
                {saved > 0 && <small>You save {inr(saved)}</small>}
              </div>
              <button type="button" className={styles.placeOrder} onClick={onPlaceOrder} disabled={busy}>Place Order</button>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body
  );
};

export default MobileCart;
