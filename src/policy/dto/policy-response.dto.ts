import { ApiProperty } from '@nestjs/swagger';

export class ProductResponseDto {
  @ApiProperty({ description: 'Product unique identifier' })
  id: string;

  @ApiProperty({ description: 'Product name' })
  name: string;

  @ApiProperty({ description: 'Insurance category (crop, flight, defi)' })
  category: string;

  @ApiProperty({ description: 'Oracle trigger type (Threshold, Range)' })
  triggerType: string;

  @ApiProperty({ description: 'Trigger threshold in 7-decimal fixed point' })
  threshold: string;

  @ApiProperty({ description: 'Comparison operator (gte, lte, eq)' })
  comparison: string;

  @ApiProperty({ description: 'Minimum coverage amount in 7-decimal fixed point' })
  coverageMin: string;

  @ApiProperty({ description: 'Maximum coverage amount in 7-decimal fixed point' })
  coverageMax: string;

  @ApiProperty({ description: 'Premium rate in basis points (500 = 5%)' })
  premiumRate: number;

  @ApiProperty({ description: 'Version of the premium-rate template' })
  premiumRateVersion: number;

  @ApiProperty({ description: 'Maximum policy duration in days' })
  maxDuration: number;

  @ApiProperty({ description: 'Product status (Active, Inactive, Deprecated)' })
  status: string;
}

export class PolicyResponseDto {
  @ApiProperty({ description: 'Policy unique identifier (UUID)' })
  id: string;

  @ApiProperty({ description: 'Associated product ID' })
  productId: string;

  @ApiProperty({ description: 'Policyholder Stellar wallet address' })
  policyholder: string;

  @ApiProperty({ description: 'Coverage amount in XLM (7-decimal fixed point)' })
  coverageXlm: string;

  @ApiProperty({ description: 'Premium paid in XLM (7-decimal fixed point)', nullable: true })
  premiumPaid: string | null;

  @ApiProperty({ description: 'Oracle data key used for trigger evaluation' })
  oracleKey: string;

  @ApiProperty({ description: 'Policy start timestamp (Unix seconds)' })
  startTime: number;

  @ApiProperty({ description: 'Policy end timestamp (Unix seconds)' })
  endTime: number;

  @ApiProperty({ description: 'Policy status (ACTIVE, EXPIRED, CANCELLED, CLAIMED)' })
  status: string;

  @ApiProperty({ description: 'Stellar transaction hash for policy creation', nullable: true })
  txHash: string | null;

  @ApiProperty({ description: 'Total number of claims submitted for this policy', example: 0 })
  claimsCount: number;
}

export class CancellationResponseDto extends PolicyResponseDto {
  @ApiProperty({
    description:
      'Pro-rated premium refund owed for the unused coverage period (7-decimal fixed point). ' +
      'Calculation only -- no on-chain refund entrypoint exists yet, so this must be paid out manually/off-chain.',
  })
  refundAmountXlm: string;
}
