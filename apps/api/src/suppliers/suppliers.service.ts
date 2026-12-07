import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  SupplierVerificationStatus,
  UserRole,
  documentTypes,
  type ChoosePlanInput,
  type PaymentAccountInput,
  type SupplierLocationInput,
  type UpdateSupplierProfileInput,
} from '@autoparts/shared';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditLogService } from '../common/audit-log.service';
import { CryptoService } from '../common/crypto.service';
import { StorageService } from '../storage/storage.service';
import { DimePayService } from '../payments/dimepay.service';
import { HandyPayService } from '../payments/handypay.service';
import { PlatformBillingService } from '../payments/platform-billing.service';
import type { AuthenticatedUser } from '../common/current-user.decorator';

const SUBMITTABLE_STATUSES: string[] = [
  SupplierVerificationStatus.DRAFT,
  SupplierVerificationStatus.ADDITIONAL_INFO_REQUIRED,
];

@Injectable()
export class SuppliersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly storage: StorageService,
    private readonly crypto: CryptoService,
    private readonly dimePay: DimePayService,
    private readonly handyPay: HandyPayService,
    private readonly platformBilling: PlatformBillingService,
  ) {}

  private async requireOwnSupplier(userId: string) {
    const supplierUser = await this.prisma.supplierUser.findFirst({
      where: { userId },
      include: {
        supplier: {
          include: {
            verifications: {
              orderBy: { createdAt: 'desc' },
              take: 1,
              include: { documents: true },
            },
          },
        },
      },
    });
    if (!supplierUser)
      throw new NotFoundException('No supplier account found for this user.');
    return supplierUser.supplier;
  }

  private async requireSupplierId(userId: string): Promise<string> {
    const supplierUser = await this.prisma.supplierUser.findFirst({
      where: { userId },
      select: { supplierId: true },
    });
    if (!supplierUser)
      throw new NotFoundException('No supplier account found for this user.');
    return supplierUser.supplierId;
  }

  async getMySupplier(userId: string) {
    const supplier = await this.requireOwnSupplier(userId);
    const verification = supplier.verifications[0];
    return {
      id: supplier.id,
      tradingName: supplier.tradingName,
      legalBusinessName: supplier.legalBusinessName,
      phone: supplier.phone,
      website: supplier.website,
      physicalAddress: supplier.physicalAddress,
      description: supplier.description,
      verificationStatus: supplier.verificationStatus,
      verification: verification
        ? {
            id: verification.id,
            status: verification.status,
            submittedAt: verification.submittedAt,
            documents: verification.documents.map((doc) => ({
              id: doc.id,
              documentType: doc.documentType,
              uploadedAt: doc.uploadedAt,
            })),
          }
        : null,
    };
  }

  async addDocument(
    userId: string,
    documentType: string,
    file: { buffer: Buffer; originalname: string },
  ) {
    const supplier = await this.requireOwnSupplier(userId);
    const verification = supplier.verifications[0];
    if (!verification || !SUBMITTABLE_STATUSES.includes(verification.status)) {
      throw new BadRequestException(
        'Documents can only be added while your application is in draft or needs more information.',
      );
    }

    const key = await this.storage.save(file.buffer, file.originalname);
    return this.prisma.supplierDocument.create({
      data: { verificationId: verification.id, documentType, fileUrl: key },
    });
  }

  async deleteDocument(userId: string, documentId: string) {
    const supplier = await this.requireOwnSupplier(userId);
    const verification = supplier.verifications[0];
    const document = verification?.documents.find(
      (doc) => doc.id === documentId,
    );
    if (!document) throw new NotFoundException('Document not found.');
    // Same lock as uploads: once submitted, the documents are the evidence
    // the admin is reviewing and must not change underneath them.
    if (!SUBMITTABLE_STATUSES.includes(verification.status)) {
      throw new BadRequestException(
        'Documents can only be removed while your application is in draft or needs more information.',
      );
    }

    await this.storage.delete(document.fileUrl);
    await this.prisma.supplierDocument.delete({ where: { id: documentId } });
  }

  async submitApplication(userId: string) {
    const supplier = await this.requireOwnSupplier(userId);
    const verification = supplier.verifications[0];
    if (!verification || !SUBMITTABLE_STATUSES.includes(verification.status)) {
      throw new BadRequestException(
        'Your application has already been submitted.',
      );
    }

    const hasBusinessRegistration = verification.documents.some(
      (doc) => doc.documentType === documentTypes[0],
    );
    if (!hasBusinessRegistration) {
      throw new BadRequestException(
        'Please upload proof of business registration before submitting.',
      );
    }

    await this.prisma.$transaction([
      this.prisma.supplierVerification.update({
        where: { id: verification.id },
        data: {
          status: SupplierVerificationStatus.SUBMITTED,
          submittedAt: new Date(),
        },
      }),
      this.prisma.supplier.update({
        where: { id: supplier.id },
        data: { verificationStatus: SupplierVerificationStatus.SUBMITTED },
      }),
    ]);

    await this.auditLog.record({
      actorUserId: userId,
      action: 'SUPPLIER_APPLICATION_SUBMITTED',
      resourceType: 'Supplier',
      resourceId: supplier.id,
    });

    const admins = await this.prisma.user.findMany({
      where: { role: { in: [UserRole.ADMIN, UserRole.SUPER_ADMIN] } },
      select: { id: true },
    });
    await this.prisma.notification.createMany({
      data: admins.map((admin) => ({
        userId: admin.id,
        type: 'SUPPLIER_APPLICATION_SUBMITTED',
        title: 'New supplier application',
        body: `${supplier.tradingName} submitted their application for review.`,
      })),
    });
  }

  // ---------- Business profile ----------

  async updateProfile(userId: string, input: UpdateSupplierProfileInput) {
    const supplierId = await this.requireSupplierId(userId);
    const supplier = await this.prisma.supplier.update({
      where: { id: supplierId },
      data: {
        tradingName: input.tradingName,
        phone: input.phone,
        website: input.website || null,
        physicalAddress: input.physicalAddress,
        description: input.description,
      },
    });
    await this.auditLog.record({
      actorUserId: userId,
      action: 'SUPPLIER_PROFILE_UPDATED',
      resourceType: 'Supplier',
      resourceId: supplierId,
    });
    return supplier;
  }

  // ---------- Locations (Section 41) ----------

  // openingHours/deliveryZones are Json? columns -- Prisma treats a
  // plain JS `null` there as a type error (it wants the explicit
  // Prisma.JsonNull sentinel to mean "set this JSON column to SQL
  // NULL", since JSON's own null and "no value" aren't the same
  // thing to it). undefined still means "leave it alone" on update.
  private toJsonField<T>(value: T | null | undefined) {
    if (value === null) return Prisma.JsonNull;
    return value as T | undefined;
  }

  async listLocations(userId: string) {
    const supplierId = await this.requireSupplierId(userId);
    return this.prisma.supplierLocation.findMany({
      where: { supplierId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async createLocation(userId: string, input: SupplierLocationInput) {
    const supplierId = await this.requireSupplierId(userId);
    return this.prisma.supplierLocation.create({
      data: {
        supplierId,
        name: input.name,
        address: input.address,
        phone: input.phone,
        latitude: input.latitude,
        longitude: input.longitude,
        openingHours: this.toJsonField(input.openingHours),
        pickupAvailable: input.pickupAvailable,
        deliveryAvailable: input.deliveryAvailable,
        deliveryZones: this.toJsonField(input.deliveryZones),
      },
    });
  }

  private async requireOwnLocation(userId: string, locationId: string) {
    const supplierId = await this.requireSupplierId(userId);
    const location = await this.prisma.supplierLocation.findFirst({
      where: { id: locationId, supplierId },
    });
    if (!location) throw new NotFoundException('Location not found.');
    return location;
  }

  async updateLocation(
    userId: string,
    locationId: string,
    input: SupplierLocationInput,
  ) {
    await this.requireOwnLocation(userId, locationId);
    return this.prisma.supplierLocation.update({
      where: { id: locationId },
      data: {
        name: input.name,
        address: input.address,
        phone: input.phone,
        latitude: input.latitude,
        longitude: input.longitude,
        openingHours: this.toJsonField(input.openingHours),
        pickupAvailable: input.pickupAvailable,
        deliveryAvailable: input.deliveryAvailable,
        deliveryZones: this.toJsonField(input.deliveryZones),
      },
    });
  }

  async deleteLocation(userId: string, locationId: string) {
    await this.requireOwnLocation(userId, locationId);
    const inventoryCount = await this.prisma.inventoryLocation.count({
      where: { locationId },
    });
    if (inventoryCount > 0) {
      throw new BadRequestException(
        'This location still has inventory assigned to it — move or remove those products first.',
      );
    }
    await this.prisma.supplierLocation.delete({ where: { id: locationId } });
  }

  // ---------- Subscription (Section 58) ----------

  async getSubscription(userId: string) {
    const supplierId = await this.requireSupplierId(userId);
    // A supplier back from HandyPay's card page may beat the webhook, and a
    // renewal may have failed since they last looked: re-read first.
    let sub = await this.prisma.subscription.findFirst({
      where: { supplierId },
      orderBy: { createdAt: 'desc' },
      include: { plan: true },
    });
    if (
      sub?.checkoutReference &&
      (!sub.handypaySubscriptionId ||
        sub.status !== 'ACTIVE' ||
        (sub.currentPeriodEnd !== null && sub.currentPeriodEnd < new Date()))
    ) {
      await this.platformBilling.syncSubscriptions().catch(() => undefined);
      sub = await this.prisma.subscription.findFirst({
        where: { supplierId },
        orderBy: { createdAt: 'desc' },
        include: { plan: true },
      });
    }
    // The free trial ran out and nothing was paid: say so.
    if (
      sub?.status === 'TRIAL' &&
      sub.trialEndsAt &&
      sub.trialEndsAt < new Date()
    ) {
      return this.prisma.subscription.update({
        where: { id: sub.id },
        data: { status: 'EXPIRED' },
        include: { plan: true },
      });
    }
    return sub;
  }

  async subscribe(userId: string, acceptRecurring: unknown) {
    if (acceptRecurring !== true) {
      throw new BadRequestException(
        'Please tick the box to agree to the recurring charge.',
      );
    }
    const supplier = await this.requireOwnSupplier(userId);
    const sub = await this.prisma.subscription.findFirst({
      where: { supplierId: supplier.id },
      orderBy: { createdAt: 'desc' },
    });
    if (!sub) {
      throw new BadRequestException(
        'Your subscription starts automatically once your application is approved.',
      );
    }
    return this.platformBilling.startSubscription(
      {
        id: supplier.id,
        email: supplier.email,
        tradingName: supplier.tradingName,
      },
      sub.id,
    );
  }

  async cancelSubscription(userId: string) {
    const supplierId = await this.requireSupplierId(userId);
    await this.platformBilling.cancelSubscription(supplierId);
    await this.auditLog.record({
      actorUserId: userId,
      action: 'SUPPLIER_SUBSCRIPTION_CANCELLED',
      resourceType: 'Supplier',
      resourceId: supplierId,
    });
    return this.getSubscription(userId);
  }

  /** The exact wording a supplier agrees to for a plan (shown before they tick the box). */
  async consentTextFor(planId: string) {
    const plan = await this.prisma.subscriptionPlan.findFirst({
      where: { id: planId, isActive: true },
    });
    if (!plan) throw new BadRequestException('That plan is not available.');
    return { text: PlatformBillingService.consentText(plan) };
  }

  async choosePlan(userId: string, input: ChoosePlanInput) {
    const supplierId = await this.requireSupplierId(userId);
    const plan = await this.prisma.subscriptionPlan.findFirst({
      where: { id: input.planId, isActive: true },
    });
    if (!plan) throw new BadRequestException('That plan is not available.');

    const existing = await this.prisma.subscription.findFirst({
      where: { supplierId },
      orderBy: { createdAt: 'desc' },
    });
    if (!existing) {
      throw new BadRequestException(
        'Your subscription starts automatically once your application is approved.',
      );
    }
    if (existing.handypaySubscriptionId && existing.status === 'ACTIVE') {
      throw new BadRequestException(
        'Cancel your current subscription first (it stays active until the period you paid for ends), then choose a new plan.',
      );
    }

    const updated = await this.prisma.subscription.update({
      where: { id: existing.id },
      data: { planId: plan.id },
      include: { plan: true },
    });
    await this.auditLog.record({
      actorUserId: userId,
      action: 'SUPPLIER_PLAN_CHANGED',
      resourceType: 'Subscription',
      resourceId: existing.id,
      metadata: { planName: plan.name },
    });
    return updated;
  }

  // ---------- Payment connection (Section 27) ----------
  // The marketplace never holds supplier sale funds (Rule 1): the supplier
  // connects their OWN LuniPay/Fygaro/DimePay account. For DimePay we
  // now confirm the credentials against their real sandbox/production
  // API before marking the account CONNECTED (see verifyCredentials()
  // below) -- LuniPay and Fygaro remain self-attested until their own
  // integrations are built out the same way.

  async getPaymentAccount(userId: string) {
    const supplierId = await this.requireSupplierId(userId);
    const account = await this.prisma.supplierPaymentAccount.findUnique({
      where: { supplierId },
    });
    if (!account) return null;
    return {
      supplierId,
      provider: account.provider,
      status: account.status,
      publicIdentifier: account.publicIdentifier,
      maskedApiKey: account.encryptedApiKey
        ? CryptoService.mask(this.crypto.decrypt(account.encryptedApiKey))
        : null,
      maskedApiSecret: account.encryptedApiSecret
        ? CryptoService.mask(this.crypto.decrypt(account.encryptedApiSecret))
        : null,
      connectedAt: account.connectedAt,
    };
  }

  async updatePaymentAccount(userId: string, input: PaymentAccountInput) {
    const supplierId = await this.requireSupplierId(userId);

    if (input.provider === 'DIMEPAY' && input.apiSecret) {
      const result = await this.dimePay.verifyCredentials({
        clientKey: input.apiKey,
        signingSecret: input.apiSecret,
      });
      if (!result.valid) {
        throw new BadRequestException(
          result.reason ?? "Couldn't verify these DimePay credentials.",
        );
      }
    }

    if (input.provider === 'HANDYPAY') {
      const result = await this.handyPay.verifyCredentials(input.apiKey);
      if (!result.valid) {
        throw new BadRequestException(
          result.reason ?? "Couldn't verify this HandyPay API key.",
        );
      }
    }

    const encryptedApiKey = this.crypto.encrypt(input.apiKey);
    const encryptedApiSecret = input.apiSecret
      ? this.crypto.encrypt(input.apiSecret)
      : undefined;

    await this.prisma.supplierPaymentAccount.upsert({
      where: { supplierId },
      create: {
        supplierId,
        provider: input.provider,
        publicIdentifier: input.publicIdentifier,
        encryptedApiKey,
        encryptedApiSecret,
        status: 'CONNECTED',
        connectedAt: new Date(),
      },
      update: {
        provider: input.provider,
        publicIdentifier: input.publicIdentifier,
        encryptedApiKey,
        encryptedApiSecret,
        status: 'CONNECTED',
        connectedAt: new Date(),
      },
    });

    await this.auditLog.record({
      actorUserId: userId,
      action: 'SUPPLIER_PAYMENT_CONNECTED',
      resourceType: 'Supplier',
      resourceId: supplierId,
      metadata: { provider: input.provider },
    });

    return this.getPaymentAccount(userId);
  }

  /** Any authenticated request for a document's bytes goes through here. */
  async getDocumentFile(documentId: string, requester: AuthenticatedUser) {
    const document = await this.prisma.supplierDocument.findUnique({
      where: { id: documentId },
      include: {
        verification: { include: { supplier: { include: { users: true } } } },
      },
    });
    if (!document) throw new NotFoundException('Document not found.');

    const isAdmin =
      requester.role === UserRole.ADMIN ||
      requester.role === UserRole.SUPER_ADMIN;
    const isOwner = document.verification.supplier.users.some(
      (u) => u.userId === requester.id,
    );
    if (!isAdmin && !isOwner) throw new ForbiddenException();

    const buffer = await this.storage.read(document.fileUrl);
    return { buffer, documentType: document.documentType };
  }

  async getInvoices(userId: string) {
    const supplierId = await this.requireSupplierId(userId);
    // A supplier who has just come back from HandyPay may beat the webhook:
    // settle any statement whose checkout was started before listing.
    const started = await this.prisma.supplierInvoice.findMany({
      where: {
        supplierId,
        status: 'PENDING',
        providerReference: { not: null },
      },
      select: { id: true },
    });
    for (const inv of started) {
      await this.platformBilling.settleIfPaid(inv.id).catch(() => false);
    }
    return this.prisma.supplierInvoice.findMany({
      where: { supplierId },
      orderBy: { periodStart: 'desc' },
    });
  }

  async payInvoice(userId: string, invoiceId: string) {
    const supplier = await this.requireOwnSupplier(userId);
    return this.platformBilling.startPayment(
      {
        id: supplier.id,
        email: supplier.email,
        tradingName: supplier.tradingName,
      },
      invoiceId,
    );
  }
}
