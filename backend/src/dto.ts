import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';

export class AnalyzeDto {
  @IsString() @MinLength(1) @MaxLength(4096) url!: string;
}
export class DownloadDto {
  @IsUUID() analysis_id!: string;
  @IsString() @MinLength(1) @MaxLength(120) format_id!: string;
  @IsUUID() idempotency_key!: string;
}
export class RetryDto { @IsUUID() idempotency_key!: string }
export class ProviderDto {
  @IsString() @MinLength(1) @MaxLength(100) name!: string;
  @Transform(({ value }) => Array.isArray(value) ? [...new Set(value.map((v: unknown) => typeof v === 'string' ? v.toLowerCase().trim().replace(/\.$/, '') : v))] : value)
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(30)
  @Matches(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, { each: true })
  domains!: string[];
  @IsIn(['yt_dlp', 'generic', 'direct']) adapter_key = 'yt_dlp';
  @IsBoolean() enabled = true;
}
