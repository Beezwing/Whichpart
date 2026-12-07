import { Injectable, NotFoundException } from '@nestjs/common';
import type { AvailabilityRequestInput } from '@autoparts/shared';
import { PrismaService } from '../prisma/prisma.service';
import { InventoryService } from '../common/inventory.service';
import { paidSupplierWhere } from '../common/paid-supplier';

/**
 * Everything here is public and unauthenticated (Rule 10) — but every
 * query still filters to isActive products from APPROVED suppliers only
 * (Rule 9). A product/supplier that fails that check 404s exactly like
 * one that doesn't exist; we never reveal that a draft/suspended record
 * exists at all. Products also need their supplier to be paid up
 * (paidSupplierWhere); the supplier's profile page stays, without items.
 */
@Injectable()
export class MarketplaceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inventory: InventoryService,
  ) {}

  async getProduct(id: string) {
    const product = await this.prisma.product.findFirst({
      where: {
        id,
        isActive: true,
        supplier: paidSupplierWhere(),
      },
      include: {
        images: { orderBy: { sortOrder: 'asc' } },
        category: true,
        brand: true,
        compatibilities: true,
        inventory: { include: { location: true } },
        supplier: {
          select: {
            id: true,
            tradingName: true,
            verificationStatus: true,
            physicalAddress: true,
          },
        },
      },
    });
    if (!product) throw new NotFoundException('Product not found.');
    return product;
  }

  async getSupplier(id: string) {
    const supplier = await this.prisma.supplier.findFirst({
      where: { id, verificationStatus: 'APPROVED' },
      select: {
        id: true,
        tradingName: true,
        description: true,
        phone: true,
        website: true,
        verificationStatus: true,
        createdAt: true,
        locations: {
          select: {
            id: true,
            name: true,
            address: true,
            phone: true,
            openingHours: true,
            pickupAvailable: true,
            deliveryAvailable: true,
            deliveryZones: true,
          },
        },
        _count: {
          select: {
            products: {
              where: { isActive: true, supplier: paidSupplierWhere() },
            },
          },
        },
      },
    });
    if (!supplier) throw new NotFoundException('Supplier not found.');
    return supplier;
  }

  /**
   * Per-location stock check for a batch of items from one supplier's cart
   * -- lets checkout default to a location that can actually fulfill the
   * order, and show a specific warning about whichever one the customer
   * has selected, before they ever submit the order itself.
   */
  async getAvailability(supplierId: string, input: AvailabilityRequestInput) {
    const supplier = await this.prisma.supplier.findFirst({
      where: { id: supplierId, verificationStatus: 'APPROVED' },
      select: { locations: { select: { id: true } } },
    });
    if (!supplier) throw new NotFoundException('Supplier not found.');

    const locations = await this.inventory.getAvailabilityByLocation(
      input.items,
      supplier.locations.map((l) => l.id),
    );
    return { locations };
  }
}
