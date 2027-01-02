// ─── modules/order/order-admin.service.ts ──────────────────────
import mongoose, { QueryFilter } from "mongoose";
import { Order, IOrder, OrderStatus, PaymentMethod } from "./order.model.js";
import { OrderStatusBucket, getStatusesForBucket, ORDER_STATUS_BUCKET_MAP, ALL_ORDER_STATUSES } from "./order.constants.js";
import { restoreStockForOrder } from "./stock.service.js";
import { refundPaidOrder } from "./order.service.js";
import { shiprocketClient } from "../../lib/shiprocket.js";
import { sendEmail } from "../../email/email.service.js";
import { EMAIL_SUBJECTS } from "../../constants/customer/email.js";
import { orderCancelledEmailTemplate } from "../../email/templates/order-cancelled.js";
import { validateObjectId } from "../../utils/mongoIDValidator.js";
import { ApiError } from "../../utils/ApiError.js";

export interface AdminOrderListQuery {
    page?: number;
    limit?: number;
    status?: OrderStatusBucket;
    paymentMethod?: PaymentMethod;
    dateFrom?: string; // ISO date
    dateTo?: string;   // ISO date
    search?: string;   // orderNumber / billingEmail / mobileNumber / AWB
}

export interface AdminOrderListItem {
    _id: string;
    orderNumber: string;
    customerName: string;
    billingEmail: string;
    mobileNumber: string;
    createdAt: Date;
    itemsCount: number;
    grandTotal: number;
    paymentMethod: PaymentMethod;
    paymentStatus: string;
    status: OrderStatus;
    statusBucket: OrderStatusBucket | null;
    awb?: string;
    courierName?: string;
    shiprocketStatus?: string;
}

function buildFilter(query: AdminOrderListQuery): mongoose.QueryFilter<IOrder> {
    const filter: mongoose.QueryFilter<IOrder> = {};

    if (query.status) {
        filter.status = { $in: getStatusesForBucket(query.status) };
    }

    if (query.paymentMethod) {
        filter["payment.method"] = query.paymentMethod;
    }

    if (query.dateFrom || query.dateTo) {
        filter.createdAt = {};
        if (query.dateFrom) filter.createdAt.$gte = new Date(query.dateFrom);
        if (query.dateTo) {
            const end = new Date(query.dateTo);
            end.setHours(23, 59, 59, 999);
            filter.createdAt.$lte = end;
        }
    }

    if (query.search) {
        const regex = new RegExp(query.search.trim(), "i");
        filter.$or = [
            { orderNumber: regex },
            { billingEmail: regex },
            { "deliveryAddress.mobileNumber": regex },
            { "shiprocket.awb": regex },
        ];
    }

    return filter;
}

export async function fetchAdminOrderList(query: AdminOrderListQuery) {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 20));
    const skip = (page - 1) * limit;

    const filter = buildFilter(query);

    const [rows, total] = await Promise.all([
        Order.find(filter)
            .select(
                "orderNumber deliveryAddress.fullName deliveryAddress.mobileNumber billingEmail createdAt items grandTotal payment.method payment.status status shiprocket.awb shiprocket.courierName shiprocket.status"
            )
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean(),
        Order.countDocuments(filter),
    ]);

    const orders: AdminOrderListItem[] = rows.map((o: any) => ({
        _id: o._id.toString(),
        orderNumber: o.orderNumber,
        customerName: o.deliveryAddress?.fullName ?? "—",
        billingEmail: o.billingEmail,
        mobileNumber: o.deliveryAddress?.mobileNumber ?? "—",
        createdAt: o.createdAt,
        itemsCount: o.items?.length ?? 0,
        grandTotal: o.grandTotal,
        paymentMethod: o.payment?.method,
        paymentStatus: o.payment?.status,
        status: o.status,
        statusBucket: ORDER_STATUS_BUCKET_MAP[o.status as OrderStatus] ?? null,
        awb: o.shiprocket?.awb,
        courierName: o.shiprocket?.courierName,
        shiprocketStatus: o.shiprocket?.status,
    }));

    return {
        orders,
        pagination: {
            page,
            limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / limit)),
        },
    };
}

/* ────────────────────────────────────────────────────────────
 * Single order — full detail for the /manage-orders/[orderId] page
 * ──────────────────────────────────────────────────────────── */
export async function fetchAdminOrderById(orderId: string) {
    validateObjectId(orderId, "orderId");

    const order = await Order.findById(orderId).lean();
    if (!order) {
        throw new ApiError(404, "Order not found");
    }

    // lean() skips schema defaults, so orders placed before offers existed need them filled in here.
    return {
        ...order,
        _id: order._id.toString(),
        items: order.items.map((item) => ({ ...item, isFreeGift: item.isFreeGift === true })),
        offer: order.offer ?? { code: null, saving: 0 },
        finalSale: order.finalSale === true,
        statusBucket: ORDER_STATUS_BUCKET_MAP[order.status as OrderStatus] ?? null,
    };
}

export async function updateOrderStatusManually(
    orderId: string,
    newStatus: OrderStatus,
    note: string | undefined,
    adminIdentifier: string
) {
    validateObjectId(orderId, "orderId");

    if (!ALL_ORDER_STATUSES.includes(newStatus)) {
        throw new ApiError(400, `Invalid status. Must be one of: ${ALL_ORDER_STATUSES.join(", ")}`);
    }

    const order = await Order.findById(orderId);
    if (!order) {
        throw new ApiError(404, "Order not found");
    }

    const previousStatus = order.status;
    order.status = newStatus;
    order.statusHistory.push({
        status: newStatus,
        timestamp: new Date(),
        note: note
            ? `${note} (manual override from "${previousStatus}" by ${adminIdentifier})`
            : `Manually changed from "${previousStatus}" by ${adminIdentifier}`,
        source: "admin",
    });

    // Cancelling used to change the status and nothing else: the units the
    // order had taken were never given back, so every cancellation quietly ate
    // stock, and the customer was told nothing at all.
    const isCancelling = newStatus === "cancelled" && previousStatus !== "cancelled";

    if (isCancelling) {
        order.cancelledAt = new Date();

        // Cancel with the courier too, as the customer-facing path already
        // does. Without this an admin cancellation left a live shipment behind
        // and someone had to remember to cancel it in Shiprocket by hand.
        // Best effort: the cancellation stands either way, and the failure is
        // recorded on the order so it can be chased.
        if (order.shiprocket?.orderId) {
            try {
                await shiprocketClient.cancelOrder(order.shiprocket.orderId);
                order.shiprocket.status = "cancelled";
            } catch (err: any) {
                const message = err?.message || "Shiprocket cancellation failed";
                order.shiprocket.status = `cancel_failed: ${message}`;
                console.error(`[order] Shiprocket cancel failed for ${order.orderNumber}`, err);
            }
        }

        // stockRestored is what keeps this from paying out twice if an order is
        // moved through "cancelled" again later.
        if (!order.stockRestored) {
            await restoreStockForOrder(
                order.items.map((item) => ({
                    productId: item.productId,
                    quantity: item.quantity,
                    name: item.name || "item",
                }))
            );
            order.stockRestored = true;
        }
    }

    await order.save();

    if (isCancelling && order.billingEmail) {
        // Best effort: the order is already cancelled and the stock already
        // back. A mail failure must not undo either or fail the request.
        try {
            await sendEmail({
                to: order.billingEmail,
                subject: EMAIL_SUBJECTS.orderCancelled,
                html: orderCancelledEmailTemplate({
                    name: order.deliveryAddress?.fullName || "there",
                    orderNumber: order.orderNumber.toString(),
                    paymentMethod: order.payment?.method,
                }),
            });
        } catch (err) {
            console.error(`[order] cancellation email failed for ${order.orderNumber}`, err);
        }
    }

    if (isCancelling) {
        return (await refundPaidOrder(order)) ?? order;
    }

    return order;
}