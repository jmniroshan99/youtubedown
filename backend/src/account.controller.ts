import { Body, Controller, Get, Patch, Req, UseGuards } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsIn, IsString, MaxLength, ValidateIf } from 'class-validator';
import { AuthGuard, UserRequest } from './auth.guard';
import { DatabaseService } from './database.service';

export class ProfileUpdate {
  @Transform(({ value }) => typeof value === 'string' ? value.trim().normalize('NFC') : value)
  @IsString() @MaxLength(100)
  display_name!: string;
}

export class SettingsUpdate {
  @ValidateIf((_object, value) => value !== undefined) @IsIn(['dark', 'light']) theme?: 'dark' | 'light';
  @ValidateIf((_object, value) => value !== undefined) @IsIn(['en', 'si']) language?: 'en' | 'si';
}

@Controller('api/me')
@UseGuards(AuthGuard)
export class AccountController {
  constructor(private readonly database: DatabaseService) {}

  @Get('profile')
  profile(@Req() request: UserRequest) { return this.database.profile(request.user.id); }

  @Patch('profile')
  updateProfile(@Req() request: UserRequest, @Body() body: ProfileUpdate) {
    return this.database.updateProfile(request.user.id, body.display_name);
  }

  @Get('settings')
  settings(@Req() request: UserRequest) { return this.database.settings(request.user.id); }

  @Patch('settings')
  updateSettings(@Req() request: UserRequest, @Body() body: SettingsUpdate) {
    return this.database.updateSettings(request.user.id, body);
  }
}
