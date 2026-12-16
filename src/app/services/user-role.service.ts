import { Injectable, computed, signal } from '@angular/core';
import { 
  Firestore, 
  collection, 
  doc,
  setDoc, 
  updateDoc, 
  deleteDoc, 
  query, 
  where, 
  getDocs,
  addDoc
} from '@angular/fire/firestore';
import { AuthService } from './auth.service';
import { FirestoreSecurityService } from '../core/services/firestore-security.service';
import { OfflineDocumentService } from '../core/services/offline-document.service';
import { UserRole } from '../interfaces/user-role.interface';

@Injectable({
  providedIn: 'root'
})
export class UserRoleService {
  // Ensure default roles exist for a company
  async ensureDefaultRoles(companyId: string) {
    const storeId = this.authService.getCurrentPermission()?.storeId;
    if (!storeId) {
      throw new Error('No store selected while creating default roles');
    }
    const defaultRoles = [
      { roleId: 'creator', name: 'Creator', description: 'Full access to all features.' },
      { roleId: 'store_manager', name: 'Store Manager', description: 'Manage stores and products.' },
      { roleId: 'cashier', name: 'Cashier', description: 'Access POS and products only.' }
    ];
    const roleDefRef = collection(this.firestore, 'roleDefinition');
    for (const role of defaultRoles) {
      const q = query(roleDefRef, where('storeId', '==', storeId), where('roleId', '==', role.roleId));
      const snap = await getDocs(q);
      if (snap.empty) {
        const roleData = {
          companyId,
          storeId,
          roleId: role.roleId,
          name: role.name,
          description: role.description,
          permissions: this.getDefaultPermissionsForRole(role.roleId),
          createdAt: new Date(),
          updatedAt: new Date()
        };
        // 🔥 NEW APPROACH: Use OfflineDocumentService for offline-safe creation
        await this.offlineDocService.createDocument('roleDefinition', roleData);
      }
    }
  }

  // Helper: get default permissions for a role
  getDefaultPermissionsForRole(roleId: string) {
    if (roleId === 'creator') {
      return {
        canViewAccess: true,
        canViewUserRoles: true,
        canAddProducts: true,
        canAddStore: true,
        canAddUser: true,
        canMakePOS: true,
        canRemoveUsers: true,
        canViewInventory: true,
        canViewPOS: true,
        canViewProducts: true,
        canViewStore: true,
        canViewCompanyProfile: true,
        canEditCompanyProfile: true,
        canAddCompanyProfile: true,
        canViewOverview: true
      };
    } else if (roleId === 'store_manager') {
      return {
        canViewAccess: true,
        canViewUserRoles: true,
        canAddProducts: true,
        canAddStore: true,
        canAddUser: true,
        canMakePOS: true,
        canRemoveUsers: true,
        canViewInventory: true,
        canViewPOS: true,
        canViewProducts: true,
        canViewStore: true,
        canViewCompanyProfile: true,
        canEditCompanyProfile: true,
        canAddCompanyProfile: true,
        canViewOverview: true
      };
    } else if (roleId === 'cashier') {
      return {
        canViewAccess: false,
        canViewUserRoles: false,
        canAddProducts: false,
        canAddStore: false,
        canAddUser: false,
        canMakePOS: true,
        canRemoveUsers: false,
        canViewInventory: false,
        canViewPOS: true,
        canViewProducts: true,
        canViewStore: false,
        canViewCompanyProfile: true,
        canEditCompanyProfile: false,
        canAddCompanyProfile: false,
        canViewOverview: false
      };
    }
    // Custom roles: return empty or default permissions
    return {};
  }
  private readonly userRolesSignal = signal<UserRole[]>([]);
  
  // Public signals
  readonly userRoles = computed(() => this.userRolesSignal());
  readonly totalUserRoles = computed(() => this.userRolesSignal().length);

  constructor(
    private firestore: Firestore, 
    private authService: AuthService,
    private firestoreSecurityService: FirestoreSecurityService,
    private offlineDocService: OfflineDocumentService
  ) {}

  async loadUserRoles() {
    try {
      const currentUser = await this.authService.waitForAuth();
      const currentPermission = this.authService.getCurrentPermission();
      
      if (!currentUser || !currentPermission?.companyId || !currentPermission.storeId) {
        console.warn('No current user or company/store permission found');
        this.userRolesSignal.set([]);
        return;
      }

      const userRolesRef = collection(this.firestore, 'userRoles');
      const storesSnapshot = await getDocs(query(
        collection(this.firestore, 'stores'),
        where('companyId', '==', currentPermission.companyId)
      ));
      const roleSnapshots = await Promise.all(storesSnapshot.docs.map(store =>
        getDocs(query(userRolesRef, where('storeId', '==', store.id)))
      ));
      const roleDocs = roleSnapshots.flatMap(snapshot => snapshot.docs);
      
      const userRoles = roleDocs.map(doc => {
        const data = doc.data();
        return {
          id: doc.id,
          userId: data['userId'] || '',
          email: data['email'] || '',
          roleId: data['roleId'] || '',
          storeId: data['storeId'] || '',
          companyId: data['companyId'] || '',
          createdAt: data['createdAt']?.toDate() || new Date(),
          updatedAt: data['updatedAt']?.toDate() || new Date()
        } as UserRole;
      });
      
      this.userRolesSignal.set(userRoles);
    } catch (error) {
      console.error('Error loading user roles:', error);
      this.userRolesSignal.set([]);
    }
  }

  async createUserRole(userRoleData: Omit<UserRole, 'id' | 'createdAt' | 'updatedAt' | 'companyId'>): Promise<void> {
    try {
      const currentUser = await this.authService.waitForAuth();
      const currentPermission = this.authService.getCurrentPermission();
      if (!currentUser || !currentPermission?.companyId || !currentPermission.storeId) {
        throw new Error('No authenticated user or store ID found');
      }

      const userRolesRef = collection(this.firestore, 'userRoles');
      const docData = {
        ...userRoleData,
        companyId: currentPermission.companyId,
        storeId: userRoleData.storeId || currentPermission.storeId,
        createdAt: new Date(),
        updatedAt: new Date()
      };

      // Update user's permissions array in users collection
      const userDocs = await getDocs(query(
        collection(this.firestore, 'users'),
        where('companyId', '==', currentPermission.companyId),
        where('uid', '==', userRoleData.userId)
      ));
      const userDoc = userDocs.docs[0];
      if (!userDoc) {
        throw new Error('User not found in the current company');
      }

      // Add user role to userRoles collection using the offline-safe service.
      await this.offlineDocService.createDocument('userRoles', docData);
      
      let permissions: any[] = [];
      const userData = userDoc.data();
      permissions = Array.isArray(userData?.['permissions']) ? [...userData['permissions']] : [];
      
      // Check if permission for this company already exists
      const existingPermIdx = permissions.findIndex(p => p.companyId === currentPermission.companyId);
      if (existingPermIdx >= 0) {
        // Update existing permission
        permissions[existingPermIdx] = {
          ...permissions[existingPermIdx],
          storeId: userRoleData.storeId,
          roleId: userRoleData.roleId
        };
      } else {
        // Add new permission
        permissions.push({
          companyId: currentPermission.companyId,
          storeId: userRoleData.storeId,
          roleId: userRoleData.roleId
        });
      }
      
      const permissionUpdate = {
        permissions: permissions,
        updatedAt: new Date()
      };
      
      try {
        await this.offlineDocService.updateDocument('users', userDoc.id, permissionUpdate);
      } catch (updateError) {
        console.error('❌ Failed to update user permissions:', updateError);
        const errorMessage = updateError instanceof Error ? updateError.message : String(updateError);
        
        if (errorMessage.includes('network') || errorMessage.includes('timeout') || !navigator.onLine) {
          console.log('📱 User permission update queued offline');
          // The offline document service should handle queuing
        } else {
          throw new Error('Failed to update user permissions. Please try again.');
        }
      }

      await this.loadUserRoles(); // Refresh the data
    } catch (error) {
      console.error('Error creating user role:', error);
      throw error;
    }
  }

  async updateUserRole(userRoleId: string, userRoleData: Partial<UserRole>): Promise<void> {
    try {
      const currentUser = await this.authService.waitForAuth();
      const currentPermission = this.authService.getCurrentPermission();
      if (!currentUser || !currentPermission?.companyId) {
        throw new Error('No authenticated user or company ID found');
      }

      // Verify the user role belongs to the current user's company
      const existingUserRole = this.getUserRole(userRoleId);
      if (!existingUserRole || existingUserRole.companyId !== currentPermission.companyId) {
        throw new Error('User role not found or access denied');
      }

      const userRoleDocRef = doc(this.firestore, 'userRoles', userRoleId);
      
      try {
        await this.offlineDocService.updateDocument('userRoles', userRoleId, {
          ...userRoleData,
          companyId: currentPermission.companyId, // Ensure companyId cannot be changed
          updatedAt: new Date()
        });
      } catch (updateError) {
        console.error('❌ Failed to update user role:', updateError);
        const errorMessage = updateError instanceof Error ? updateError.message : String(updateError);
        
        if (errorMessage.includes('network') || errorMessage.includes('timeout') || !navigator.onLine) {
          console.log('📱 User role update queued offline');
          // The offline document service should handle queuing
        } else {
          throw new Error('Failed to update user role. Please try again.');
        }
      }
      
      await this.loadUserRoles(); // Refresh the data
    } catch (error) {
      console.error('Error updating user role:', error);
      throw error;
    }
  }

  async deleteUserRole(userRoleId: string): Promise<void> {
    try {
      
      const currentUser = await this.authService.waitForAuth();
      const currentPermission = this.authService.getCurrentPermission();
      
      if (!currentUser || !currentPermission?.companyId) {
        throw new Error('No authenticated user or company ID found');
      }

      // Verify the user role belongs to the current user's company
      const existingUserRole = this.getUserRole(userRoleId);
      
      if (!existingUserRole || existingUserRole.companyId !== currentPermission.companyId) {
        console.error('🔍 [UserRoleService] User role not found or access denied');
        console.error('🔍 [UserRoleService] existingUserRole:', existingUserRole);
        console.error('🔍 [UserRoleService] currentPermission.companyId:', currentPermission.companyId);
        throw new Error('User role not found or access denied');
      }

  const userRoleDocRef = doc(this.firestore, 'userRoles', userRoleId);
  await this.offlineDocService.deleteDocument('userRoles', userRoleId);
      await this.loadUserRoles(); // Refresh the data
    } catch (error) {
      console.error('Error deleting user role:', error);
      throw error;
    }
  }

  getUserRole(userRoleId: string): UserRole | undefined {
    const currentUser = this.authService.currentUser();
    const currentPermission = this.authService.getCurrentPermission();
    
    if (!currentUser || !currentPermission?.companyId) {
      return undefined;
    }
    
    const allUserRoles = this.userRolesSignal();
    
    const foundRole = allUserRoles.find(userRole => {
      return userRole.id === userRoleId && userRole.companyId === currentPermission.companyId;
    });
    
    return foundRole;
  }

  getUserRoleByEmail(email: string): UserRole | undefined {
    const currentUser = this.authService.currentUser();
    const currentPermission = this.authService.getCurrentPermission();
    if (!currentUser || !currentPermission?.companyId) {
      return undefined;
    }
    
    return this.userRolesSignal().find(userRole => 
      userRole.email === email && userRole.companyId === currentPermission.companyId
    );
  }

  getUserRoleByUserId(userId: string): UserRole | undefined {
    const currentUser = this.authService.currentUser();
    const currentPermission = this.authService.getCurrentPermission();
    if (!currentUser || !currentPermission?.companyId) {
      return undefined;
    }
    
    return this.userRolesSignal().find(userRole => 
      userRole.userId === userId && userRole.companyId === currentPermission.companyId
    );
  }

  // Get all user roles for the current user's company
  getCompanyUserRoles(): UserRole[] {
    const currentUser = this.authService.currentUser();
    const currentPermission = this.authService.getCurrentPermission();
    
    if (!currentUser || !currentPermission?.companyId) {
      return [];
    }
    
    const allUserRoles = this.userRolesSignal();
    
    const filteredUserRoles = allUserRoles.filter(userRole => {
      const matches = userRole.companyId === currentPermission.companyId;
      return matches;
    });
    
    return filteredUserRoles;
  }

  // Search user roles by email
  searchUserRolesByEmail(emailQuery: string): UserRole[] {
    const companyUserRoles = this.getCompanyUserRoles();
    if (!emailQuery.trim()) {
      return companyUserRoles;
    }
    
    return companyUserRoles.filter(userRole => 
      userRole.email.toLowerCase().includes(emailQuery.toLowerCase()) ||
      userRole.userId.toLowerCase().includes(emailQuery.toLowerCase())
    );
  }
}
