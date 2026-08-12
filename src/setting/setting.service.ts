import {
  BadRequestException,
  Inject,
  NotFoundException,
  Injectable,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThanOrEqual, Repository } from 'typeorm';
import { Setting } from './setting.entity';
import { UpdateSettingsDto } from './dtos/update-settings.dto';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '@/redis/redis.provider';
import { removeUndefined } from '@/common/utils/remove-undefined.util';
import { addDays, startOfDay } from 'date-fns';

@Injectable()
export class SettingService {
  constructor(
    @InjectRepository(Setting)
    private readonly settingRepository: Repository<Setting>,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async getSettings(): Promise<Setting> {
    const cachedSettings = await this.redis.get('settings');
    let settings: Setting;

    if (!cachedSettings) {
      settings = (await this.settingRepository.findOne({
        where: {
          effective_from: LessThanOrEqual(new Date()),
        },
        order: {
          effective_from: 'DESC',
        },
      })) as Setting;

      if (!settings) {
        throw new NotFoundException('Settings not found');
      }

      // Store settings data into Redis
      await this.redis.set('settings', JSON.stringify(settings), 'EX', 3600);
    } else {
      settings = JSON.parse(cachedSettings); //Parsing cached settings that was stored into Redis
    }

    return settings;
  }

  async createNewSettings(
    dto: UpdateSettingsDto,
    effectiveFrom: Date,
  ): Promise<Setting> {
    const settings = this.settingRepository.create({
      ...dto,
      effective_from: effectiveFrom,
    });

    await this.settingRepository.save(settings);

    return settings;
  }

  async deleteLatestSettings(): Promise<void> {
    const latest = await this.settingRepository.findOne({
      order: {
        effective_from: 'DESC',
      },
    });

    if (!latest) {
      throw new NotFoundException('Cannot found settings in the system !');
    }

    await this.settingRepository.remove(latest);
  }

  async updateSettings(dto: UpdateSettingsDto): Promise<Setting> {
    const settings = await this.settingRepository.find({
      order: {
        effective_from: 'ASC',
      },
    });

    if (settings.length === 0) {
      throw new NotFoundException('There is no settings found !');
    }

    const finalOpening = dto.opening_time ?? settings[0].opening_time;
    const finalClosing = dto.closing_time ?? settings[0].closing_time;

    if (finalOpening === finalClosing) {
      throw new BadRequestException(
        'Opening time and closing time cannot be the same',
      );
    }

    const today = startOfDay(new Date());
    let latestSettings: Setting;

    if (settings.length > 1) {
      if (startOfDay(settings[1].effective_from) <= today) {
        Object.assign(settings[0], settings[1]);
      }
      await this.deleteLatestSettings();
    }

    if (dto.booking_window_days) {
      settings[0].booking_window_days = dto.booking_window_days;
    }

    await this.settingRepository.save(settings[0]);

    const clearDto = removeUndefined(dto);
    const dtoKeys = Object.keys(clearDto);

    const isOnlyBookingWindow =
      dtoKeys.length === 0 ||
      (dtoKeys.length === 1 && dtoKeys[0] === 'booking_window_days');

    if (isOnlyBookingWindow) {
      await this.redis.del('settings');
      return settings[0]; 
    }

    const { id, updated_at, ...settingFields } = settings[0];
    const fullFutureData = {
      ...settingFields,
      ...clearDto,
    };

    latestSettings = await this.createNewSettings(
      fullFutureData,
      addDays(today, settings[0].booking_window_days),
    );

    await this.redis.del('settings'); // Removed cached settings

    return latestSettings;
  }
}
